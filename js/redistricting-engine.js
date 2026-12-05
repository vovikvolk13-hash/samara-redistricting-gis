/* ==========================================================================
   Алгоритмическое ядро автоматической нарезки округов без правовых нарушений:
   1. Математический Pre-check выполнимости норм ст. 18 ФЗ № 67-ФЗ
   2. Мультистарт: взвешенная пространственная инициализация k-means++ + связный рост
   3. Оптимизация без разрыва связности (Simulated Annealing + 2-opt граничный обмен + BFS)
   Асинхронное выполнение по чанкам с индикацией прогресса и возможностью отмены
   ========================================================================== */

(function (global) {
  'use strict';

  const SamaraGIS = (global.SamaraGIS = global.SamaraGIS || {});

  function yieldToBrowser() {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  /**
   * Предварительная проверка математической выполнимости разбиения (Pre-check).
   */
  function runPreCheck(params) {
    const {
      territories,
      K,
      maxDeviationPct = 10,
      allowRemote30Pct = true,
      splitCities = true,
      hasLvl9Available = false
    } = params;

    const totalVoters = territories.reduce((s, t) => s + (Number(t.voters) || 0), 0);
    if (territories.length === 0) {
      return {
        feasible: false,
        fatal: true,
        reason: 'Границы территорий еще не загружены на карту.'
      };
    }
    if (totalVoters <= 0) {
      return {
        feasible: false,
        fatal: true,
        reason: 'Численность избирателей не заполнена (сумма равна 0). Нажмите «Заполнить ориентировочными данными» или введите значения.'
      };
    }
    if (K < 2 || K > territories.length) {
      return {
        feasible: false,
        fatal: true,
        reason: `Количество округов (K = ${K}) должно быть от 2 до числа загруженных территорий (${territories.length}).`
      };
    }

    const norm = totalVoters / K;
    const oversized = [];

    for (const t of territories) {
      const tolPct =
        allowRemote30Pct && t.isRemote ? Math.max(maxDeviationPct, 30) : maxDeviationPct;
      const maxAllowed = norm * (1 + tolPct / 100);
      if (t.voters > maxAllowed) {
        oversized.push({
          territory: t,
          voters: t.voters,
          maxAllowed: Math.round(maxAllowed),
          excessPct: ((t.voters - norm) / norm) * 100
        });
      }
    }

    if (oversized.length > 0) {
      oversized.sort((a, b) => b.voters - a.voters);
      const worst = oversized[0];
      const canFixWithLvl9 = !splitCities && hasLvl9Available;

      // Оценка максимального K без дробления текущих полигонов
      const maxUnitVoters = Math.max(...territories.map((t) => t.voters));
      const maxFeasibleK = Math.max(
        2,
        Math.floor((totalVoters * (1 + maxDeviationPct / 100)) / maxUnitVoters)
      );

      return {
        feasible: false,
        fatal: false,
        norm: Math.round(norm),
        oversized,
        suggestSplitCities: canFixWithLvl9,
        suggestSubdivideSectors: !canFixWithLvl9 && K > maxFeasibleK,
        maxFeasibleK,
        reason: canFixWithLvl9
          ? `Численность неделимой территории «${worst.territory.name}» (${SamaraGIS.fmtInt(worst.voters)} изб.) превышает верхний предел одного округа (${SamaraGIS.fmtInt(worst.maxAllowed)} изб. при норме ${SamaraGIS.fmtInt(norm)} ±${maxDeviationPct}%). Включите деление крупных городов (Самара, Тольятти) на внутригородские районы!`
          : `Для K = ${K} округов средняя норма составляет ${SamaraGIS.fmtInt(norm)} изб. (верхний предел +${maxDeviationPct}% = ${SamaraGIS.fmtInt(worst.maxAllowed)} изб.), но неделимая территория «${worst.territory.name}» насчитывает ${SamaraGIS.fmtInt(worst.voters)} изб. (+${worst.excessPct.toFixed(1)}%). Без деления крупных районов на избирательные сектора (ТИК/УИК) точное соблюдение ±${maxDeviationPct}% возможно при K ≤ ${maxFeasibleK}.`
      };
    }

    return {
      feasible: true,
      fatal: false,
      norm: Math.round(norm),
      oversized: []
    };
  }

  /**
   * Фаза 1: Выбор K стартовых центров (взвешенный k-means++ с приоритетом крупных узлов)
   * и гарантированно связный рост округов до полного покрытия графа.
   */
  function buildInitialPartition(ctx, seedVariant) {
    const { territories, adj, sharedBorderKm, centroidDistKm, K, norm } = ctx;
    const n = territories.length;
    const assignment = new Int32Array(n); // 0 = не назначен, 1..K = округ

    const seeds = [];
    const usedAsSeed = new Uint8Array(n);

    // Крупные территории (> 52% от нормы одного округа) целесообразно сразу разводить по разным центрам
    const heavyNodes = territories
      .filter((t) => t.voters >= norm * 0.52)
      .sort((a, b) => b.voters - a.voters);

    for (const h of heavyNodes) {
      if (seeds.length >= K) break;
      seeds.push(h.index);
      usedAsSeed[h.index] = 1;
    }

    // Если еще нет ни одного центра — выбираем случайный взвешенно по числу избирателей
    if (seeds.length === 0) {
      const sorted = territories.slice().sort((a, b) => b.voters - a.voters);
      const pickIdx = seedVariant % Math.min(n, Math.max(3, K));
      const first = sorted[pickIdx].index;
      seeds.push(first);
      usedAsSeed[first] = 1;
    }

    // Добираем остальные стартовые центры по схеме k-means++
    while (seeds.length < K) {
      const weights = new Float64Array(n);
      let sumW = 0;
      for (let i = 0; i < n; i++) {
        if (usedAsSeed[i]) continue;
        let minD = Infinity;
        for (let s = 0; s < seeds.length; s++) {
          const d = centroidDistKm[i][seeds[s]];
          if (d < minD) minD = d;
        }
        const popFactor = (territories[i].voters + 0.3 * norm) / norm;
        const w = Math.pow(Math.max(1, minD), 2) * popFactor;
        weights[i] = w;
        sumW += w;
      }

      if (sumW <= 0) {
        for (let i = 0; i < n; i++) {
          if (!usedAsSeed[i]) {
            seeds.push(i);
            usedAsSeed[i] = 1;
            break;
          }
        }
      } else {
        let r = Math.random() * sumW;
        let chosen = -1;
        for (let i = 0; i < n; i++) {
          if (usedAsSeed[i]) continue;
          r -= weights[i];
          if (r <= 0) {
            chosen = i;
            break;
          }
        }
        if (chosen === -1) {
          chosen = territories.findIndex((_, idx) => !usedAsSeed[idx]);
        }
        seeds.push(chosen);
        usedAsSeed[chosen] = 1;
      }
    }

    const districtPop = new Float64Array(K + 1);
    const districtMembers = Array.from({ length: K + 1 }, () => []);

    for (let d = 1; d <= K; d++) {
      const sNode = seeds[d - 1];
      assignment[sNode] = d;
      districtPop[d] = territories[sNode].voters;
      districtMembers[d].push(sNode);
    }

    let assignedCount = K;

    // Жадный сбалансированный рост связных округов: всегда расширяем наименее населенный округ,
    // имеющий свободных соседей
    while (assignedCount < n) {
      let bestDistrict = -1;
      let minPop = Infinity;

      for (let d = 1; d <= K; d++) {
        let hasFreeNeighbor = false;
        for (const u of districtMembers[d]) {
          for (const v of adj[u]) {
            if (assignment[v] === 0) {
              hasFreeNeighbor = true;
              break;
            }
          }
          if (hasFreeNeighbor) break;
        }
        if (hasFreeNeighbor && districtPop[d] < minPop) {
          minPop = districtPop[d];
          bestDistrict = d;
        }
      }

      if (bestDistrict === -1) break;

      const seedNode = seeds[bestDistrict - 1];
      const candidates = new Set();
      for (const u of districtMembers[bestDistrict]) {
        for (const v of adj[u]) {
          if (assignment[v] === 0) candidates.add(v);
        }
      }

      let chosenV = -1;
      let bestScore = Infinity;

      for (const v of candidates) {
        let shared = 0;
        for (const u of districtMembers[bestDistrict]) {
          shared += sharedBorderKm[v].get(u) || 0;
        }
        const distKm = centroidDistKm[v][seedNode];
        const projectedOvershoot = Math.max(
          0,
          (districtPop[bestDistrict] + territories[v].voters - norm) / norm
        );
        // Приоритет: ближе к центру округа, длиннее общая граница, без переполнения нормы
        const noise = (Math.random() - 0.5) * 3.5;
        const score = distKm - 1.6 * shared + 120 * projectedOvershoot + noise;
        if (score < bestScore) {
          bestScore = score;
          chosenV = v;
        }
      }

      if (chosenV === -1) break;
      assignment[chosenV] = bestDistrict;
      districtPop[bestDistrict] += territories[chosenV].voters;
      districtMembers[bestDistrict].push(chosenV);
      assignedCount++;
    }

    // Доприсоединение оставшихся анклавов / карманов к смежным округам с наименьшим населением
    let guard = 0;
    while (assignedCount < n && guard++ < n * 4) {
      for (let u = 0; u < n; u++) {
        if (assignment[u] !== 0) continue;
        let targetD = -1;
        let bestAfterPop = Infinity;
        for (const v of adj[u]) {
          const d = assignment[v];
          if (d > 0) {
            const afterPop = districtPop[d] + territories[u].voters;
            if (afterPop < bestAfterPop) {
              bestAfterPop = afterPop;
              targetD = d;
            }
          }
        }
        if (targetD !== -1) {
          assignment[u] = targetD;
          districtPop[targetD] += territories[u].voters;
          districtMembers[targetD].push(u);
          assignedCount++;
        }
      }
    }

    return assignment;
  }

  /**
   * Фаза 2: Simulated Annealing + локальный поиск с граничными переносами и парными обменами (2-swap)
   * при строгом сохранении связности (BFS) на каждом шаге.
   */
  async function optimizePartitionSA(ctx, initialAssignment, options) {
    const {
      territories,
      adj,
      sharedBorderKm,
      K,
      norm,
      maxDeviationPct,
      allowRemote30Pct,
      minPolsbyPopper,
      regionSpanKm
    } = ctx;
    const { iterations = 2400, onChunkProgress = null, shouldCancel = null } = options;

    const n = territories.length;
    const assign = new Int32Array(initialAssignment);

    // Инкрементальные структуры состояния каждого округа (1..K)
    const nodes = Array.from({ length: K + 1 }, () => new Set());
    const pop = new Float64Array(K + 1);
    const remoteCnt = new Int32Array(K + 1);
    const areaKm2 = new Float64Array(K + 1);
    const extPerimKm = new Float64Array(K + 1);
    const sumWeightedLon = new Float64Array(K + 1);
    const sumWeightedLat = new Float64Array(K + 1);

    for (let u = 0; u < n; u++) {
      const d = assign[u];
      nodes[d].add(u);
      pop[d] += territories[u].voters;
      if (territories[u].isRemote) remoteCnt[d]++;
      areaKm2[d] += territories[u].areaKm2;
      sumWeightedLon[d] += territories[u].centroid[0] * territories[u].areaKm2;
      sumWeightedLat[d] += territories[u].centroid[1] * territories[u].areaKm2;
    }

    for (let d = 1; d <= K; d++) {
      let pSum = 0;
      let sharedTwice = 0;
      for (const u of nodes[d]) {
        pSum += territories[u].perimeterKm;
        for (const v of nodes[d]) {
          if (u !== v) {
            sharedTwice += sharedBorderKm[u].get(v) || 0;
          }
        }
      }
      const minCirclePerim = Math.sqrt(4 * Math.PI * Math.max(0.01, areaKm2[d]));
      extPerimKm[d] = Math.max(minCirclePerim, pSum - sharedTwice);
    }

    /**
     * Целевая функция штрафа одного округа:
     * (а) Жесткий квадратично-линейный штраф за выход за пределы ±10% (или ±30% для труднодоступных);
     * (б) Балансировка численности к идеальной средней норме;
     * (в) Штраф за низкую компактность Полсби — Поппера и разброс до центроида округа.
     */
    function calcDistrictEnergy(d) {
      const sz = nodes[d].size;
      if (sz === 0) return 1e9;

      const tol =
        (allowRemote30Pct && remoteCnt[d] > 0
          ? Math.max(maxDeviationPct, 30)
          : maxDeviationPct) / 100;

      const relDev = Math.abs(pop[d] - norm) / (norm || 1);
      let energy = 0;

      // (а) Жесткий правовой штраф ст. 18 ФЗ № 67-ФЗ
      if (relDev > tol) {
        const over = relDev - tol;
        energy += 12000 + 320000 * over * over + 6500 * over;
      }

      // (б) Стремление приблизить численность каждого округа к идеальной норме
      energy += 210 * relDev * relDev;

      // (в) Геометрическая компактность Полсби — Поппера + пространственная собранность
      const a = Math.max(0.01, areaKm2[d]);
      const p = Math.max(Math.sqrt(4 * Math.PI * a), extPerimKm[d]);
      const pp = (4 * Math.PI * a) / (p * p);

      if (pp < minPolsbyPopper) {
        const diff = minPolsbyPopper - pp;
        energy += 180 * diff * diff + 34 * (1 - pp);
      } else {
        energy += 22 * (1 - pp);
      }

      // Момент инерции относительно центроида округа (защита от «щупалец»)
      const cLon = sumWeightedLon[d] / a;
      const cLat = sumWeightedLat[d] / a;
      const cosLat = Math.cos((cLat * Math.PI) / 180);
      let dispSum = 0;
      for (const u of nodes[d]) {
        const dx = (territories[u].centroid[0] - cLon) * 111.32 * cosLat;
        const dy = (territories[u].centroid[1] - cLat) * 110.574;
        dispSum += Math.hypot(dx, dy);
      }
      const avgDispNorm = dispSum / sz / Math.max(20, regionSpanKm);
      energy += 26 * avgDispNorm;

      return energy;
    }

    const districtEnergy = new Float64Array(K + 1);
    let totalEnergy = 0;
    for (let d = 1; d <= K; d++) {
      districtEnergy[d] = calcDistrictEnergy(d);
      totalEnergy += districtEnergy[d];
    }

    let bestAssign = new Int32Array(assign);
    let bestEnergy = totalEnergy;

    // Вспомогательная функция переноса узла u из dFrom в dTo с обновлением всех метрик
    function applyNodeMove(u, dFrom, dTo) {
      const t = territories[u];
      let sharedWithFrom = 0;
      for (const w of nodes[dFrom]) {
        if (w !== u) sharedWithFrom += sharedBorderKm[u].get(w) || 0;
      }
      let sharedWithTo = 0;
      for (const w of nodes[dTo]) {
        sharedWithTo += sharedBorderKm[u].get(w) || 0;
      }

      nodes[dFrom].delete(u);
      nodes[dTo].add(u);
      assign[u] = dTo;

      pop[dFrom] -= t.voters;
      pop[dTo] += t.voters;

      if (t.isRemote) {
        remoteCnt[dFrom]--;
        remoteCnt[dTo]++;
      }

      areaKm2[dFrom] = Math.max(0.01, areaKm2[dFrom] - t.areaKm2);
      areaKm2[dTo] += t.areaKm2;

      sumWeightedLon[dFrom] -= t.centroid[0] * t.areaKm2;
      sumWeightedLat[dFrom] -= t.centroid[1] * t.areaKm2;
      sumWeightedLon[dTo] += t.centroid[0] * t.areaKm2;
      sumWeightedLat[dTo] += t.centroid[1] * t.areaKm2;

      extPerimKm[dFrom] = Math.max(
        Math.sqrt(4 * Math.PI * areaKm2[dFrom]),
        extPerimKm[dFrom] - t.perimeterKm + 2 * sharedWithFrom
      );
      extPerimKm[dTo] = Math.max(
        Math.sqrt(4 * Math.PI * areaKm2[dTo]),
        extPerimKm[dTo] + t.perimeterKm - 2 * sharedWithTo
      );

      return { sharedWithFrom, sharedWithTo };
    }

    const tStart = 120.0;
    const tEnd = 0.08;
    const chunkSize = 240;

    for (let iter = 0; iter < iterations; iter++) {
      if (iter > 0 && iter % chunkSize === 0) {
        if (shouldCancel && shouldCancel()) break;
        if (onChunkProgress) onChunkProgress(iter / iterations);
        await yieldToBrowser();
      }

      const progress = iter / iterations;
      // В последних 18% итераций переходим в чистый жадный локальный спуск (T -> 0)
      const temperature =
        progress > 0.82 ? 0.0001 : tStart * Math.pow(tEnd / tStart, progress / 0.82);

      // 85% шагов — перенос одной граничной территории; 15% — парный обмен (2-swap) между соседними округами
      if (Math.random() < 0.85) {
        // Выбираем случайную граничную вершину u
        const startIdx = Math.floor(Math.random() * n);
        let chosenU = -1;
        let chosenTargetD = -1;

        for (let offset = 0; offset < n; offset++) {
          const u = (startIdx + offset) % n;
          const dFrom = assign[u];
          if (nodes[dFrom].size <= 1) continue;

          const nbrs = adj[u];
          let targetD = -1;
          // Случайный выбор соседнего округа
          const rStart = Math.floor(Math.random() * nbrs.length);
          for (let k = 0; k < nbrs.length; k++) {
            const v = nbrs[(rStart + k) % nbrs.length];
            if (assign[v] !== dFrom) {
              targetD = assign[v];
              break;
            }
          }
          if (targetD !== -1) {
            chosenU = u;
            chosenTargetD = targetD;
            break;
          }
        }

        if (chosenU === -1) continue;
        const dFrom = assign[chosenU];
        const dTo = chosenTargetD;

        // Строгая проверка сохранения связности (BFS) исходного округа!
        if (!SamaraGIS.GeoGraph.remainsContiguousAfterRemoval(nodes[dFrom], chosenU, adj)) {
          continue;
        }

        const oldEFrom = districtEnergy[dFrom];
        const oldETo = districtEnergy[dTo];
        const prevPerimFrom = extPerimKm[dFrom];
        const prevPerimTo = extPerimKm[dTo];

        applyNodeMove(chosenU, dFrom, dTo);

        const newEFrom = calcDistrictEnergy(dFrom);
        const newETo = calcDistrictEnergy(dTo);
        const delta = newEFrom + newETo - (oldEFrom + oldETo);

        if (delta <= 0 || Math.random() < Math.exp(-delta / temperature)) {
          districtEnergy[dFrom] = newEFrom;
          districtEnergy[dTo] = newETo;
          totalEnergy += delta;
          if (totalEnergy < bestEnergy) {
            bestEnergy = totalEnergy;
            bestAssign = new Int32Array(assign);
          }
        } else {
          // Откат переноса
          applyNodeMove(chosenU, dTo, dFrom);
          extPerimKm[dFrom] = prevPerimFrom;
          extPerimKm[dTo] = prevPerimTo;
        }
      } else {
        // Парный граничный обмен u ∈ d1 <-> v ∈ d2 для точной подгонки численности
        const u = Math.floor(Math.random() * n);
        const d1 = assign[u];
        if (nodes[d1].size <= 1) continue;

        let d2 = -1;
        for (const nb of adj[u]) {
          if (assign[nb] !== d1) {
            d2 = assign[nb];
            break;
          }
        }
        if (d2 === -1 || nodes[d2].size <= 1) continue;

        // Ищем вершину v ∈ d2, граничащую с d1 (кроме u)
        let candidateV = -1;
        for (const v of nodes[d2]) {
          let touchesD1 = false;
          for (const nb of adj[v]) {
            if (nb !== u && assign[nb] === d1) {
              touchesD1 = true;
              break;
            }
          }
          if (touchesD1) {
            // И проверяем, что u граничит с d2 \ {v}
            let uTouchesD2WithoutV = false;
            for (const nb of adj[u]) {
              if (nb !== v && assign[nb] === d2) {
                uTouchesD2WithoutV = true;
                break;
              }
            }
            if (uTouchesD2WithoutV) {
              candidateV = v;
              break;
            }
          }
        }

        if (candidateV === -1) continue;

        const oldE1 = districtEnergy[d1];
        const oldE2 = districtEnergy[d2];
        const prevP1 = extPerimKm[d1];
        const prevP2 = extPerimKm[d2];

        applyNodeMove(u, d1, d2);
        applyNodeMove(candidateV, d2, d1);

        // Строгая BFS проверка связности обоих округов после обмена
        const c1 = SamaraGIS.GeoGraph.checkSubgraphContiguity(Array.from(nodes[d1]), adj);
        const c2 = SamaraGIS.GeoGraph.checkSubgraphContiguity(Array.from(nodes[d2]), adj);

        if (!c1.isContiguous || !c2.isContiguous) {
          applyNodeMove(candidateV, d1, d2);
          applyNodeMove(u, d2, d1);
          extPerimKm[d1] = prevP1;
          extPerimKm[d2] = prevP2;
          continue;
        }

        const newE1 = calcDistrictEnergy(d1);
        const newE2 = calcDistrictEnergy(d2);
        const delta = newE1 + newE2 - (oldE1 + oldE2);

        if (delta <= 0 || Math.random() < Math.exp(-delta / temperature)) {
          districtEnergy[d1] = newE1;
          districtEnergy[d2] = newE2;
          totalEnergy += delta;
          if (totalEnergy < bestEnergy) {
            bestEnergy = totalEnergy;
            bestAssign = new Int32Array(assign);
          }
        } else {
          applyNodeMove(candidateV, d1, d2);
          applyNodeMove(u, d2, d1);
          extPerimKm[d1] = prevP1;
          extPerimKm[d2] = prevP2;
        }
      }
    }

    return { assignment: bestAssign, energy: bestEnergy };
  }

  /**
   * Упорядочивает номера округов (1..K) географически (с севера на юг / с запада на восток),
   * чтобы нумерация на карте выглядела логично и читаемо, как в официальных схемах ЦИК РФ.
   */
  function normalizeDistrictNumbering(territories, assignment, K) {
    const stats = [];
    for (let d = 1; d <= K; d++) {
      let sumLon = 0;
      let sumLat = 0;
      let cnt = 0;
      for (let i = 0; i < territories.length; i++) {
        if (assignment[i] === d) {
          sumLon += territories[i].centroid[0];
          sumLat += territories[i].centroid[1];
          cnt++;
        }
      }
      stats.push({
        oldId: d,
        lat: cnt ? sumLat / cnt : 0,
        lon: cnt ? sumLon / cnt : 0
      });
    }

    // Сортировка сверху вниз (север -> юг) и слева направо (запад -> восток)
    stats.sort((a, b) => b.lat - a.lat || a.lon - b.lon);
    const remap = new Int32Array(K + 1);
    stats.forEach((st, idx) => {
      remap[st.oldId] = idx + 1;
    });

    const out = new Int32Array(assignment.length);
    for (let i = 0; i < assignment.length; i++) {
      out[i] = remap[assignment[i]] || 1;
    }
    return out;
  }

  /**
   * Главная асинхронная функция мультистарт-оптимизации схемы округов.
   */
  async function runRedistricting(params) {
    const {
      territories,
      adj,
      sharedBorderKm,
      centroidDistKm,
      K,
      maxDeviationPct = 10,
      allowRemote30Pct = true,
      minPolsbyPopper = 0.25,
      splitCities = true,
      multiStarts = 4,
      iterationsPerStart = 2400,
      onProgress = null,
      onLog = null,
      shouldCancel = null
    } = params;

    const totalVoters = territories.reduce((s, t) => s + (Number(t.voters) || 0), 0);
    const norm = totalVoters / K;

    // Оценка масштаба региона (макс. расстояние между центроидами)
    let regionSpanKm = 120;
    for (let i = 0; i < territories.length; i++) {
      for (let j = i + 1; j < territories.length; j++) {
        if (centroidDistKm[i][j] > regionSpanKm) regionSpanKm = centroidDistKm[i][j];
      }
    }

    const ctx = {
      territories,
      adj,
      sharedBorderKm,
      centroidDistKm,
      K,
      norm,
      maxDeviationPct,
      allowRemote30Pct,
      minPolsbyPopper,
      regionSpanKm
    };

    if (onLog) {
      onLog(
        'info',
        `Старт алгоритма: K = ${K} окр., норма = ${SamaraGIS.fmtInt(norm)} изб., допуск ±${maxDeviationPct}%, целевой PP ≥ ${minPolsbyPopper.toFixed(2)}, мультистартов: ${multiStarts}.`
      );
    }

    let bestOverallAssignment = null;
    let bestOverallAudit = null;
    let bestCompositeRank = Infinity;

    for (let s = 0; s < multiStarts; s++) {
      if (shouldCancel && shouldCancel()) {
        if (onLog) onLog('warn', 'Выполнение алгоритма остановлено пользователем.');
        break;
      }

      if (onProgress) {
        onProgress({
          percent: Math.round((s / multiStarts) * 100),
          stage: `Мультистарт ${s + 1} из ${multiStarts}: инициализация k-means++ и связный рост…`
        });
      }
      await yieldToBrowser();

      const initAssign = buildInitialPartition(ctx, s);

      const saResult = await optimizePartitionSA(ctx, initAssign, {
        iterations: iterationsPerStart,
        shouldCancel,
        onChunkProgress: (subFrac) => {
          if (onProgress) {
            const pct = Math.round(((s + subFrac) / multiStarts) * 100);
            onProgress({
              percent: Math.min(98, pct),
              stage: `Мультистарт ${s + 1} из ${multiStarts}: локальный поиск Simulated Annealing (${Math.round(subFrac * 100)}%)…`
            });
          }
        }
      });

      const orderedAssign = normalizeDistrictNumbering(territories, saResult.assignment, K);
      for (let i = 0; i < territories.length; i++) {
        territories[i].district = orderedAssign[i];
      }

      const audit = SamaraGIS.LegalAudit.evaluateScheme({
        territories,
        adj,
        K,
        maxDeviationPct,
        allowRemote30Pct,
        minPolsbyPopper,
        splitCities
      });

      // Ранжирование запусков: 1) минимум нарушений закона (0 лучше любого >0), 2) макс. средний PP и мин. отклонение
      const rankScore =
        audit.legalViolations.length * 1e6 +
        audit.geometryWarnings.length * 400 +
        audit.maxAbsDevPct * 15 -
        audit.avgPP * 500;

      if (onLog) {
        const statusStr =
          audit.legalViolations.length === 0
            ? '0 нарушений закона ✓'
            : `нарушений: ${audit.legalViolations.length}`;
        onLog(
          audit.legalViolations.length === 0 ? 'ok' : 'warn',
          `Прогон #${s + 1}: ${statusStr} | макс. откл. ${audit.maxAbsDevPct.toFixed(2)}% | ср. PP = ${audit.avgPP.toFixed(3)}`
        );
      }

      if (rankScore < bestCompositeRank) {
        bestCompositeRank = rankScore;
        bestOverallAssignment = orderedAssign;
        bestOverallAudit = audit;
      }
    }

    if (bestOverallAssignment) {
      for (let i = 0; i < territories.length; i++) {
        territories[i].district = bestOverallAssignment[i];
      }
    }

    if (onProgress) {
      onProgress({ percent: 100, stage: 'Формирование схемы завершено.' });
    }

    if (bestOverallAudit && onLog) {
      if (bestOverallAudit.isFullyCompliant) {
        onLog(
          'ok',
          `Выбран лучший вариант: СООТВЕТСТВУЕТ ст. 18 ФЗ № 67-ФЗ (макс. отклонение ${bestOverallAudit.maxAbsDevPct.toFixed(2)}%, ср. компактность PP = ${bestOverallAudit.avgPP.toFixed(3)}).`
        );
      } else {
        onLog(
          'err',
          `Лучший найденный вариант содержит ${bestOverallAudit.legalViolations.length} несоответствий (см. вкладку «3. Правовой аудит»).`
        );
      }
    }

    return bestOverallAudit;
  }

  SamaraGIS.RedistrictingEngine = {
    runPreCheck,
    runRedistricting
  };
})(window);

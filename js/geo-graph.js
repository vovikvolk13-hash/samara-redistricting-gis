/* ==========================================================================
   Геопространственное ядро (Turf.js):
   - Геодезическая площадь (м² / км²), периметр (м / км), центроиды
   - Коэффициент компактности Полсби — Поппера (PP = 4πA / P²)
   - Построение графа смежности полигонов (turf.buffer + turf.booleanIntersects)
   - Проверка связности округов (BFS) и объединение границ (turf.union)
   ========================================================================== */

(function (global) {
  'use strict';

  const SamaraGIS = (global.SamaraGIS = global.SamaraGIS || {});

  /**
   * Извлекает массив линейных сегментов всех колец полигона для быстрой оценки
   * длины общей границы и минимального расстояния между границами.
   */
  function extractSegments(geometry) {
    const segs = [];
    if (!geometry) return segs;

    function processRing(ring) {
      if (!Array.isArray(ring) || ring.length < 2) return;
      for (let i = 0; i < ring.length - 1; i++) {
        const a = ring[i];
        const b = ring[i + 1];
        if (!a || !b) continue;
        const mx = (a[0] + b[0]) * 0.5;
        const my = (a[1] + b[1]) * 0.5;
        // Приближенная длина сегмента в км на широте сегмента
        const cosLat = Math.cos((my * Math.PI) / 180);
        const dxKm = (b[0] - a[0]) * 111.32 * cosLat;
        const dyKm = (b[1] - a[1]) * 110.574;
        const lenKm = Math.hypot(dxKm, dyKm);
        if (lenKm > 0) {
          segs.push({ ax: a[0], ay: a[1], bx: b[0], by: b[1], mx, my, lenKm });
        }
      }
    }

    if (geometry.type === 'Polygon') {
      for (const ring of geometry.coordinates) processRing(ring);
    } else if (geometry.type === 'MultiPolygon') {
      for (const poly of geometry.coordinates) {
        for (const ring of poly) processRing(ring);
      }
    }
    return segs;
  }

  /**
   * Расчет геодезического периметра полигона (в метрах) через Turf.js
   * с картографической генерализацией микроизвилин рек (~90 м, масштаб 1:200 000),
   * устраняющей фрактальное завышение периметра (парадокс береговой линии OSM).
   */
  function computePerimeterMeters(feature) {
    const turf = global.turf;
    let target = feature;
    try {
      const simp = turf.simplify(feature, {
        tolerance: 0.0011,
        highQuality: false,
        mutate: false
      });
      if (simp && simp.geometry) target = simp;
    } catch (_) {
      target = feature;
    }
    const line = turf.polygonToLine(target);
    const km = turf.length(line, { units: 'kilometers' });
    return km * 1000;
  }

  /**
   * Удаляет микрощели (sliver holes площадью < 0.8 км²), возникающие на стыках речных полигонов OSM
   * при булевом объединении turf.union, сохраняя реальные муниципальные анклавы (Кинель, Чапаевск и др.).
   */
  function removeMicroSliverHoles(feature) {
    const turf = global.turf;
    if (!feature || !feature.geometry) return feature;
    const minHoleAreaM2 = 800000; // 0.8 км² (все реальные городские анклавы > 15 км²)

    const filterRings = (rings) => {
      if (!Array.isArray(rings) || rings.length <= 1) return rings;
      const outer = rings[0];
      const keptHoles = [];
      for (let i = 1; i < rings.length; i++) {
        try {
          const holePoly = turf.polygon([rings[i]]);
          if (turf.area(holePoly) >= minHoleAreaM2) {
            keptHoles.push(rings[i]);
          }
        } catch (_) {
          // ignore degenerate ring
        }
      }
      return [outer, ...keptHoles];
    };

    if (feature.geometry.type === 'Polygon') {
      feature.geometry.coordinates = filterRings(feature.geometry.coordinates);
    } else if (feature.geometry.type === 'MultiPolygon') {
      feature.geometry.coordinates = feature.geometry.coordinates.map(filterRings);
    }
    return feature;
  }

  /**
   * Индекс геометрической компактности Полсби — Поппера:
   * PP = (4 * π * Area) / Perimeter²  ∈ (0, 1], для идеального круга PP = 1.0.
   */
  function calcPolsbyPopper(areaM2, perimeterM) {
    if (!areaM2 || !perimeterM || perimeterM <= 0) return 0;
    const pp = (4 * Math.PI * areaM2) / (perimeterM * perimeterM);
    return Math.max(0, Math.min(1, pp));
  }

  /**
   * Безопасное объединение полигонов одного округа через turf.union
   * (совместимо с Turf.js v6 и v7, устойчиво к микродефектам топологии).
   */
  function unionPolygons(features) {
    const turf = global.turf;
    if (!features || features.length === 0) return null;
    if (features.length === 1) {
      return JSON.parse(JSON.stringify(features[0]));
    }

    // Проверка сигнатуры Turf v7 (принимает FeatureCollection) vs Turf v6 (принимает 2 полигона)
    let merged = JSON.parse(JSON.stringify(features[0]));
    for (let i = 1; i < features.length; i++) {
      const next = features[i];
      try {
        // В Turf v6: turf.union(poly1, poly2)
        let candidate = turf.union(merged, next);
        if (!candidate || !candidate.geometry) {
          candidate = turf.union(turf.featureCollection([merged, next]));
        }
        if (candidate && candidate.geometry) {
          merged = candidate;
        }
      } catch (_) {
        // Попытка починки микросамопересечений нулевым буфером
        try {
          const cleanA = turf.buffer(merged, 0.001, { units: 'kilometers' });
          const cleanB = turf.buffer(next, 0.001, { units: 'kilometers' });
          const candidate = turf.union(cleanA, cleanB);
          if (candidate && candidate.geometry) {
            merged = candidate;
            continue;
          }
        } catch (__) {
          // Фолбэк: сборка MultiPolygon без падения приложения
          const coords = [];
          const collect = (g) => {
            if (g.type === 'Polygon') coords.push(g.coordinates);
            else if (g.type === 'MultiPolygon') coords.push(...g.coordinates);
          };
          collect(merged.geometry);
          collect(next.geometry);
          merged = turf.multiPolygon(coords);
        }
      }
    }
    return removeMicroSliverHoles(merged);
  }

  /**
   * Оценивает длину общей границы (км) двух соседних территорий по близости сегментов (~160 м).
   */
  function estimateSharedBorderKm(segsA, segsB) {
    if (!segsA.length || !segsB.length) return 0.2;
    const tolDegLat = 0.0016; // ~175 м
    const tolDegLon = 0.0026;
    let sharedKm = 0;

    for (let i = 0; i < segsA.length; i++) {
      const sa = segsA[i];
      for (let j = 0; j < segsB.length; j++) {
        const sb = segsB[j];
        if (Math.abs(sa.my - sb.my) <= tolDegLat && Math.abs(sa.mx - sb.mx) <= tolDegLon) {
          sharedKm += sa.lenKm;
          break;
        }
      }
    }
    return Math.max(0.15, sharedKm);
  }

  /**
   * Минимальное расстояние в километрах между границами двух полигонов (по опорным точкам сегментов).
   */
  function minBoundaryDistanceKm(segsA, segsB) {
    let minD2 = Infinity;
    const stepA = Math.max(1, Math.floor(segsA.length / 180));
    const stepB = Math.max(1, Math.floor(segsB.length / 180));

    for (let i = 0; i < segsA.length; i += stepA) {
      const a = segsA[i];
      const cosLat = Math.cos((a.my * Math.PI) / 180);
      for (let j = 0; j < segsB.length; j += stepB) {
        const b = segsB[j];
        const dx = (a.mx - b.mx) * 111.32 * cosLat;
        const dy = (a.my - b.my) * 110.574;
        const d2 = dx * dx + dy * dy;
        if (d2 < minD2) minD2 = d2;
      }
    }
    return Math.sqrt(minD2);
  }

  /**
   * Подготовка объектов территорий и построение топологического графа смежности:
   * 1. Расчет геодезической площади, периметра, центроида и индекса PP каждой территории.
   * 2. Проверка смежности через расширенные bbox + turf.buffer(~120 м) + turf.booleanIntersects
   *    (корректно склеивает микрозазоры OSM и анклавы вроде Жигулёвска, Кинеля, Чапаевска, Октябрьска).
   * 3. Обнаружение изолированных островов / кластеров и соединение с ближайшим соседом с записью в лог.
   */
  function buildTerritoriesAndGraph(features, savedVotersMap = {}) {
    const turf = global.turf;
    const logs = [];
    const n = features.length;

    const territories = features.map((feature, idx) => {
      const props = feature.properties || {};
      const key = String(props.id || props.osmId || `unit_${idx}`);
      const areaM2 = turf.area(feature);
      const perimeterM = computePerimeterMeters(feature);
      const centroidFeat = turf.centroid(feature);
      let labelPtFeat = centroidFeat;
      try {
        labelPtFeat = turf.pointOnFeature(feature);
      } catch (_) {
        // fallback to centroid
      }

      const bbox = turf.bbox(feature); // [minX, minY, maxX, maxY]
      // Расширяем bbox на ~150 м для быстрого предварительного отсева пар
      const padLon = 0.0024;
      const padLat = 0.0015;
      const expandedBbox = [
        bbox[0] - padLon,
        bbox[1] - padLat,
        bbox[2] + padLon,
        bbox[3] + padLat
      ];

      // Слегка упрощенный полигон + буфер 120 метров для надежной проверки смежности через turf.booleanIntersects
      let bufferedFeature = feature;
      try {
        const simp = turf.simplify(feature, { tolerance: 0.00025, highQuality: false, mutate: false });
        bufferedFeature = turf.buffer(simp, 0.12, { units: 'kilometers' }) || simp;
      } catch (_) {
        bufferedFeature = feature;
      }

      const saved = savedVotersMap[key];
      let voters = 0;
      let isRemote = false;

      if (saved && saved.voters !== undefined) {
        voters = Number(saved.voters) || 0;
        isRemote = Boolean(saved.isRemote);
      } else if (props.voters !== undefined && !Number.isNaN(Number(props.voters))) {
        voters = Math.max(0, Math.round(Number(props.voters)));
        isRemote = Boolean(props.isRemote);
      }

      return {
        index: idx,
        key,
        osmId: props.osmId || 0,
        name: props.name || `Территория ${idx + 1}`,
        adminLevel: String(props.admin_level || '6'),
        officialStatus: props.official_status || '',
        voters,
        isRemote,
        district: null, // Номер назначенного округа (1..K)
        areaM2,
        areaKm2: areaM2 / 1e6,
        perimeterM,
        perimeterKm: perimeterM / 1000,
        polsbyPopper: calcPolsbyPopper(areaM2, perimeterM),
        centroid: centroidFeat.geometry.coordinates, // [lon, lat]
        labelPoint: labelPtFeat.geometry.coordinates, // [lon, lat]
        bbox,
        expandedBbox,
        feature,
        bufferedFeature,
        segments: extractSegments(feature.geometry)
      };
    });

    // Матрица списков смежности и весов общих границ (в км)
    const adj = Array.from({ length: n }, () => []);
    const sharedBorderKm = Array.from({ length: n }, () => new Map());

    function addEdge(i, j, borderKm) {
      if (i === j) return;
      if (!adj[i].includes(j)) adj[i].push(j);
      if (!adj[j].includes(i)) adj[j].push(i);
      sharedBorderKm[i].set(j, borderKm);
      sharedBorderKm[j].set(i, borderKm);
    }

    function bboxesOverlap(a, b) {
      return !(a[2] < b[0] || b[2] < a[0] || a[3] < b[1] || b[3] < a[1]);
    }

    // Построение ребер смежности через turf.booleanIntersects с буфером ~120 м
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (!bboxesOverlap(territories[i].expandedBbox, territories[j].expandedBbox)) {
          continue;
        }
        let intersects = false;
        try {
          intersects = turf.booleanIntersects(
            territories[i].bufferedFeature,
            territories[j].feature
          );
        } catch (_) {
          // Фолбэк по минимальному расстоянию между сегментами границ (<= 150 м)
          intersects = minBoundaryDistanceKm(territories[i].segments, territories[j].segments) <= 0.15;
        }
        if (intersects) {
          const borderKm = estimateSharedBorderKm(territories[i].segments, territories[j].segments);
          addEdge(i, j, borderKm);
        }
      }
    }

    // Проверка связности всего графа региона и автоматическая привязка изолированных островов / дефектов
    function findComponents() {
      const visited = new Uint8Array(n);
      const comps = [];
      for (let start = 0; start < n; start++) {
        if (visited[start]) continue;
        const comp = [];
        const queue = [start];
        visited[start] = 1;
        while (queue.length > 0) {
          const u = queue.shift();
          comp.push(u);
          for (const v of adj[u]) {
            if (!visited[v]) {
              visited[v] = 1;
              queue.push(v);
            }
          }
        }
        comps.push(comp);
      }
      return comps;
    }

    let components = findComponents();
    while (components.length > 1) {
      // Находим пару вершин из разных компонент с минимальным расстоянием между границами
      components.sort((a, b) => a.length - b.length);
      const smaller = components[0];
      const inSmaller = new Set(smaller);

      let bestU = smaller[0];
      let bestV = -1;
      let bestDistKm = Infinity;

      for (const u of smaller) {
        for (let v = 0; v < n; v++) {
          if (inSmaller.has(v)) continue;
          const dKm = minBoundaryDistanceKm(territories[u].segments, territories[v].segments);
          if (dKm < bestDistKm) {
            bestDistKm = dKm;
            bestU = u;
            bestV = v;
          }
        }
      }

      if (bestV !== -1) {
        addEdge(bestU, bestV, 0.1);
        logs.push({
          level: 'warn',
          text: `Изолированный участок «${territories[bestU].name}» соединен ребром с ближайшим соседом «${territories[bestV].name}» (зазор ${bestDistKm.toFixed(2)} км).`
        });
      } else {
        break;
      }
      components = findComponents();
    }

    // Матрица геодезических расстояний между центроидами территорий (км) для быстрой работы алгоритма
    const centroidDistKm = Array.from({ length: n }, () => new Float64Array(n));
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        const d = turf.distance(territories[i].centroid, territories[j].centroid, {
          units: 'kilometers'
        });
        centroidDistKm[i][j] = d;
        centroidDistKm[j][i] = d;
      }
    }

    // Освобождаем временные буферные геометрии для экономии ОЗУ
    for (const t of territories) {
      delete t.bufferedFeature;
      delete t.segments;
    }

    let edgeCount = 0;
    for (let i = 0; i < n; i++) edgeCount += adj[i].length;
    edgeCount /= 2;

    logs.unshift({
      level: 'ok',
      text: `Граф смежности построен: ${n} территорий, ${edgeCount} ребер соседства (буфер склейки 120 м).`
    });

    return {
      territories,
      adj,
      sharedBorderKm,
      centroidDistKm,
      edgeCount,
      logs
    };
  }

  /**
   * Проверка связности набора вершин одного округа методом поиска в ширину (BFS).
   * Возвращает { isContiguous: boolean, componentsCount: number }.
   */
  function checkSubgraphContiguity(nodeIndices, adj) {
    if (!nodeIndices || nodeIndices.length <= 1) {
      return { isContiguous: nodeIndices && nodeIndices.length === 1, componentsCount: nodeIndices ? nodeIndices.length : 0 };
    }
    const memberSet = new Set(nodeIndices);
    const visited = new Set();
    let componentsCount = 0;

    for (const startNode of nodeIndices) {
      if (visited.has(startNode)) continue;
      componentsCount++;
      const queue = [startNode];
      visited.add(startNode);
      while (queue.length > 0) {
        const u = queue.shift();
        const neighbors = adj[u] || [];
        for (let i = 0; i < neighbors.length; i++) {
          const v = neighbors[i];
          if (memberSet.has(v) && !visited.has(v)) {
            visited.add(v);
            queue.push(v);
          }
        }
      }
    }

    return {
      isContiguous: componentsCount === 1,
      componentsCount
    };
  }

  /**
   * Быстрая проверка (BFS), останется ли округ связным после удаления одной граничной вершины removedNode.
   * Вызывается в горячем цикле Simulated Annealing за микросекунды.
   */
  function remainsContiguousAfterRemoval(districtNodesSet, removedNode, adj) {
    const targetSize = districtNodesSet.size - 1;
    if (targetSize <= 0) return false; // Нельзя оставлять округ пустым!
    if (targetSize === 1) return true;

    let startNode = -1;
    for (const node of districtNodesSet) {
      if (node !== removedNode) {
        startNode = node;
        break;
      }
    }

    const visited = new Set([startNode]);
    const queue = [startNode];
    let head = 0;

    while (head < queue.length) {
      const u = queue[head++];
      const neighbors = adj[u];
      for (let i = 0; i < neighbors.length; i++) {
        const v = neighbors[i];
        if (v !== removedNode && districtNodesSet.has(v) && !visited.has(v)) {
          visited.add(v);
          queue.push(v);
        }
      }
    }

    return visited.size === targetSize;
  }

  /**
   * Опциональное геометрическое деление сверхкрупных городских территорий на компактные подсектора
   * (квази-ТИК/УИК) через бисекцию полигона в Turf.js — позволяет тестировать большие K (например, K=25
   * для Самарской Губернской Думы), когда один внутригородской район превышает норму одного округа.
   */
  function subdivideOversizedFeatures(rawFeatures, votersLookupFn, maxUnitVoters) {
    const turf = global.turf;
    const result = [];

    function splitFeatureOnce(feat) {
      const bbox = turf.bbox(feat); // [minX, minY, maxX, maxY]
      const cosLat = Math.cos((((bbox[1] + bbox[3]) * 0.5) * Math.PI) / 180);
      const widthKm = (bbox[2] - bbox[0]) * 111.32 * cosLat;
      const heightKm = (bbox[3] - bbox[1]) * 110.574;
      const pad = 0.05;

      let clipBoxA, clipBoxB;
      if (widthKm >= heightKm) {
        const midX = (bbox[0] + bbox[2]) * 0.5;
        clipBoxA = [bbox[0] - pad, bbox[1] - pad, midX, bbox[3] + pad];
        clipBoxB = [midX, bbox[1] - pad, bbox[2] + pad, bbox[3] + pad];
      } else {
        const midY = (bbox[1] + bbox[3]) * 0.5;
        clipBoxA = [bbox[0] - pad, bbox[1] - pad, bbox[2] + pad, midY];
        clipBoxB = [bbox[0] - pad, midY, bbox[2] + pad, bbox[3] + pad];
      }

      const partA = turf.bboxClip(feat, clipBoxA);
      const partB = turf.bboxClip(feat, clipBoxB);
      if (!partA || !partB || turf.area(partA) < 1000 || turf.area(partB) < 1000) {
        return [feat];
      }
      return [partA, partB];
    }

    for (const f of rawFeatures) {
      const v = votersLookupFn(f);
      if (v <= maxUnitVoters) {
        const clone = JSON.parse(JSON.stringify(f));
        clone.properties.voters = v;
        result.push(clone);
        continue;
      }

      const partsNeeded = Math.min(8, Math.ceil(v / (maxUnitVoters * 0.82)));
      let queue = [{ feat: JSON.parse(JSON.stringify(f)), voters: v }];

      while (queue.length < partsNeeded) {
        queue.sort((a, b) => b.voters - a.voters);
        const largest = queue.shift();
        const halves = splitFeatureOnce(largest.feat);
        if (halves.length < 2) {
          queue.unshift(largest);
          break;
        }
        const a0 = turf.area(halves[0]);
        const a1 = turf.area(halves[1]);
        const totA = a0 + a1 || 1;
        // Равномерно-площадное распределение избирателей внутри городского района (50/50 + доля площади)
        const ratio0 = 0.5 * 0.65 + (a0 / totA) * 0.35;
        const v0 = Math.round(largest.voters * ratio0);
        const v1 = largest.voters - v0;
        queue.push({ feat: halves[0], voters: v0 });
        queue.push({ feat: halves[1], voters: v1 });
      }

      queue.forEach((item, subIdx) => {
        const subFeat = item.feat;
        subFeat.properties = Object.assign({}, f.properties, {
          id: `${f.properties.id || f.properties.osmId}_sec${subIdx + 1}`,
          osmId: 0,
          name: `${f.properties.name} (сектор ${subIdx + 1}/${queue.length})`,
          voters: item.voters
        });
        result.push(subFeat);
      });
    }

    return result;
  }

  SamaraGIS.GeoGraph = {
    computePerimeterMeters,
    calcPolsbyPopper,
    unionPolygons,
    buildTerritoriesAndGraph,
    checkSubgraphContiguity,
    remainsContiguousAfterRemoval,
    subdivideOversizedFeatures
  };
})(window);

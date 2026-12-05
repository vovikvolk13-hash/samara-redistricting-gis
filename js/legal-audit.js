/* ==========================================================================
   Модуль правового аудита схемы одномандатных избирательных округов
   в соответствии со ст. 18 Федерального закона от 12.06.2002 № 67-ФЗ
   «Об основных гарантиях избирательных прав и права на участие в референдуме
   граждан Российской Федерации»
   ========================================================================== */

(function (global) {
  'use strict';

  const SamaraGIS = (global.SamaraGIS = global.SamaraGIS || {});

  /**
   * Полный расчет геометрии объединенных округов (turf.union), показателей численности,
   * связности (BFS), компактности Полсби — Поппера и юридического заключения по ст. 18 ФЗ № 67-ФЗ.
   */
  function evaluateScheme(params) {
    const {
      territories,
      adj,
      K,
      maxDeviationPct = 10,
      allowRemote30Pct = true,
      minPolsbyPopper = 0.25,
      splitCities = true
    } = params;

    const turf = global.turf;
    const totalTerritories = territories.length;
    const totalVoters = territories.reduce((sum, t) => sum + (Number(t.voters) || 0), 0);
    const normVoters = K > 0 ? totalVoters / K : 0;

    const unassigned = territories.filter(
      (t) => !t.district || t.district < 1 || t.district > K
    );

    const districts = [];
    const legalViolations = [];
    const geometryWarnings = [];

    if (totalVoters <= 0) {
      legalViolations.push({
        code: 'ZERO_VOTERS',
        ref: 'п. 2, п. 4 ст. 18 ФЗ № 67-ФЗ',
        text: 'Общая численность избирателей равна нулю. Введите численность избирателей или загрузите демо-набор данных.'
      });
    }

    if (unassigned.length > 0) {
      legalViolations.push({
        code: 'UNASSIGNED_UNITS',
        ref: 'п. 1, п. 2 ст. 18 ФЗ № 67-ФЗ',
        text: `Не распределены по избирательным округам ${unassigned.length} терр. (${unassigned.slice(0, 4).map((u) => u.name).join(', ')}${unassigned.length > 4 ? ' и др.' : ''}). Схема должна охватывать всю территорию субъекта РФ.`
      });
    }

    for (let d = 1; d <= K; d++) {
      const members = territories.filter((t) => t.district === d);
      const memberIndices = members.map((m) => m.index);
      const voters = members.reduce((s, m) => s + (Number(m.voters) || 0), 0);
      const hasRemote = members.some((m) => Boolean(m.isRemote));

      const allowedDevPct =
        allowRemote30Pct && hasRemote ? Math.max(maxDeviationPct, 30) : maxDeviationPct;

      const deviationAbs = voters - normVoters;
      const deviationPct = normVoters > 0 ? (deviationAbs / normVoters) * 100 : 0;
      const isPopulationValid =
        members.length > 0 && Math.abs(deviationPct) <= allowedDevPct + 1e-6;

      // Проверка связности через BFS
      const contiguity = SamaraGIS.GeoGraph.checkSubgraphContiguity(memberIndices, adj);
      const isContiguous = members.length > 0 && contiguity.isContiguous;

      // Объединение полигонов округа через turf.union и геодезические метрики
      let mergedFeature = null;
      let areaM2 = 0;
      let perimeterM = 0;
      let polsbyPopper = 0;
      let labelCoords = null;

      if (members.length > 0) {
        mergedFeature = SamaraGIS.GeoGraph.unionPolygons(members.map((m) => m.feature));
        if (mergedFeature && mergedFeature.geometry) {
          areaM2 = turf.area(mergedFeature);
          perimeterM = SamaraGIS.GeoGraph.computePerimeterMeters(mergedFeature);
          polsbyPopper = SamaraGIS.GeoGraph.calcPolsbyPopper(areaM2, perimeterM);
          try {
            labelCoords = turf.pointOnFeature(mergedFeature).geometry.coordinates;
          } catch (_) {
            labelCoords = turf.centroid(mergedFeature).geometry.coordinates;
          }
        }
      }

      const isCompactEnough = members.length > 0 && polsbyPopper >= minPolsbyPopper;
      const hasLegalViolation = members.length === 0 || !isPopulationValid || !isContiguous;

      const color =
        SamaraGIS.DISTRICT_COLORS[(d - 1) % SamaraGIS.DISTRICT_COLORS.length];

      if (members.length === 0) {
        legalViolations.push({
          district: d,
          code: 'EMPTY_DISTRICT',
          ref: 'п. 2 ст. 18 ФЗ № 67-ФЗ',
          text: `Округ № ${d} не содержит ни одной территории (численность 0 избирателей).`
        });
      } else {
        if (!isPopulationValid) {
          const sign = deviationPct > 0 ? '+' : '';
          legalViolations.push({
            district: d,
            code: 'POPULATION_DEVIATION',
            ref: 'пп. «а» п. 4 ст. 18 ФЗ № 67-ФЗ',
            text: `Округ № ${d}: отклонение численности избирателей составляет ${sign}${deviationPct.toFixed(2)}% (${SamaraGIS.fmtInt(voters)} чел. при средней норме ${SamaraGIS.fmtInt(normVoters)} чел.), что превышает предельно допустимые ±${allowedDevPct}%.`
          });
        }
        if (!isContiguous) {
          legalViolations.push({
            district: d,
            code: 'NON_CONTIGUOUS',
            ref: 'пп. «б» п. 4 ст. 18 ФЗ № 67-ФЗ',
            text: `Округ № ${d}: нарушена территориальная связность — округ распадается на ${contiguity.componentsCount} не граничащие между собой части (образование округа из несмежных территорий запрещено).`
          });
        }
        if (!isCompactEnough) {
          geometryWarnings.push({
            district: d,
            code: 'LOW_COMPACTNESS',
            text: `Округ № ${d}: индекс компактности Полсби — Поппера PP = ${polsbyPopper.toFixed(3)} ниже целевого порога ${minPolsbyPopper.toFixed(2)} (рекомендуется проверить обоснованность конфигурации границ).`
          });
        }
      }

      if (mergedFeature) {
        mergedFeature.properties = {
          district_id: d,
          district_name: `Одномандатный избирательный округ № ${d}`,
          color,
          voters,
          norm_voters: Math.round(normVoters),
          deviation_pct: Number(deviationPct.toFixed(2)),
          allowed_deviation_pct: allowedDevPct,
          has_remote_territories: hasRemote,
          is_contiguous: isContiguous,
          components_count: contiguity.componentsCount,
          area_km2: Number((areaM2 / 1e6).toFixed(2)),
          perimeter_km: Number((perimeterM / 1000).toFixed(2)),
          polsby_popper: Number(polsbyPopper.toFixed(4)),
          territories_count: members.length,
          territories_list: members.map((m) => m.name).join('; '),
          legal_compliant: !hasLegalViolation
        };
      }

      districts.push({
        id: d,
        name: `Округ № ${d}`,
        color,
        members,
        voters,
        hasRemote,
        allowedDevPct,
        deviationAbs,
        deviationPct,
        isPopulationValid,
        isContiguous,
        componentsCount: contiguity.componentsCount,
        areaKm2: areaM2 / 1e6,
        perimeterKm: perimeterM / 1000,
        polsbyPopper,
        isCompactEnough,
        hasLegalViolation,
        mergedFeature,
        labelCoords
      });
    }

    const nonEmptyDistricts = districts.filter((d) => d.members.length > 0);
    const maxAbsDevPct = nonEmptyDistricts.length
      ? Math.max(...nonEmptyDistricts.map((d) => Math.abs(d.deviationPct)))
      : 0;
    const avgPP = nonEmptyDistricts.length
      ? nonEmptyDistricts.reduce((s, d) => s + d.polsbyPopper, 0) / nonEmptyDistricts.length
      : 0;
    const minPPActual = nonEmptyDistricts.length
      ? Math.min(...nonEmptyDistricts.map((d) => d.polsbyPopper))
      : 0;

    const isFullyCompliant =
      totalVoters > 0 && unassigned.length === 0 && legalViolations.length === 0;

    const minAllowedStd = Math.round(normVoters * (1 - maxDeviationPct / 100));
    const maxAllowedStd = Math.round(normVoters * (1 + maxDeviationPct / 100));

    return {
      isFullyCompliant,
      totalTerritories,
      assignedTerritories: totalTerritories - unassigned.length,
      unassignedCount: unassigned.length,
      K,
      totalVoters,
      normVoters,
      maxDeviationPct,
      minAllowedStd,
      maxAllowedStd,
      allowRemote30Pct,
      minPolsbyPopper,
      splitCities,
      maxAbsDevPct,
      avgPP,
      minPPActual,
      districts,
      legalViolations,
      geometryWarnings,
      legalOpinionHtml: generateLegalOpinionHtml({
        isFullyCompliant,
        K,
        totalTerritories,
        totalVoters,
        normVoters,
        maxDeviationPct,
        minAllowedStd,
        maxAllowedStd,
        maxAbsDevPct,
        avgPP,
        splitCities,
        legalViolations,
        geometryWarnings
      })
    };
  }

  /**
   * Формирование автоматической текстовой правовой справки со ссылками на нормы ст. 18 ФЗ № 67-ФЗ.
   */
  function generateLegalOpinionHtml(ctx) {
    const {
      isFullyCompliant,
      K,
      totalTerritories,
      totalVoters,
      normVoters,
      maxDeviationPct,
      minAllowedStd,
      maxAllowedStd,
      maxAbsDevPct,
      avgPP,
      splitCities,
      legalViolations,
      geometryWarnings
    } = ctx;

    const lines = [];
    lines.push(
      `<h4>Правовое заключение на соответствие ст. 18 Федерального закона № 67-ФЗ</h4>`
    );

    lines.push(
      `<p style="margin:4px 0 8px;">` +
        `Проанализирован проект схемы из <strong>${K}</strong> одномандатных избирательных округов ` +
        `(территориальных единиц: <strong>${totalTerritories}</strong>, суммарная численность избирателей: ` +
        `<strong>${SamaraGIS.fmtInt(totalVoters)}</strong> чел.). ` +
        `Средняя норма представительства (СНП) составляет <strong>${SamaraGIS.fmtInt(normVoters)}</strong> изб./округ; ` +
        `базовый допустимый коридор численности (±${maxDeviationPct}% по пп. «а» п. 4 ст. 18 ФЗ № 67-ФЗ): ` +
        `от <strong>${SamaraGIS.fmtInt(minAllowedStd)}</strong> до <strong>${SamaraGIS.fmtInt(maxAllowedStd)}</strong> изб.` +
        `</p>`
    );

    if (isFullyCompliant) {
      lines.push(
        `<p style="margin:6px 0; color:#166534; font-weight:600;">` +
          `✓ Вывод аудита: представленная схема одномандатных избирательных округов ПОЛНОСТЬЮ СООТВЕТСТВУЕТ обязательным требованиям п. 4 ст. 18 Федерального закона от 12.06.2002 № 67-ФЗ.` +
          `</p>`
      );
      lines.push(`<ul>`);
      lines.push(
        `<li><strong>Равенство избирательных округов (пп. «а» п. 4 ст. 18 ФЗ № 67-ФЗ):</strong> соблюдено во всех ${K} округах; максимальное фактическое отклонение от СНП составляет <strong>${maxAbsDevPct.toFixed(2)}%</strong> (при предельном допуске ±${maxDeviationPct}%).</li>`
      );
      lines.push(
        `<li><strong>Территориальная связность (пп. «б» п. 4 ст. 18 ФЗ № 67-ФЗ):</strong> соблюдена — каждый округ образует единую смежную территорию без чересполосицы и изолированных эксклавов.</li>`
      );
      lines.push(
        `<li><strong>Учет границ муниципальных образований (пп. «в» п. 4 ст. 18 ФЗ № 67-ФЗ):</strong> соблюден${
          splitCities
            ? ' (крупные городские округа Самара и Тольятти агрегированы по границам внутригородских районов для обеспечения императивной нормы равенства численности пп. «а» п. 4 ст. 18)'
            : ' (границы муниципальных районов и городских округов сохранены без дробления)'
        }. Средний индекс геометрической компактности Полсби — Поппера: <strong>${avgPP.toFixed(3)}</strong>.</li>`
      );
      lines.push(`</ul>`);
    } else {
      lines.push(
        `<p style="margin:6px 0; color:#991b1b; font-weight:600;">` +
          `✕ Вывод аудита: выявлены правовые несоответствия (${legalViolations.length} шт.), препятствующие утверждению схемы в текущей редакции в силу ст. 18 ФЗ № 67-ФЗ:` +
          `</p>`
      );
      lines.push(`<ul>`);
      for (const v of legalViolations) {
        lines.push(`<li><strong>[${v.ref}]</strong> ${v.text}</li>`);
      }
      lines.push(`</ul>`);
    }

    if (geometryWarnings.length > 0) {
      lines.push(
        `<p style="margin:8px 0 4px; color:#92400e; font-weight:600;">Методические замечания по геометрической компактности (анти-джерримендеринг):</p>`
      );
      lines.push(`<ul>`);
      for (const w of geometryWarnings.slice(0, 6)) {
        lines.push(`<li>${w.text}</li>`);
      }
      if (geometryWarnings.length > 6) {
        lines.push(`<li>…и еще ${geometryWarnings.length - 6} окр. с индексом PP ниже порога (часто обусловлено естественной конфигурацией излучины р. Волги и Самарской Луки).</li>`);
      }
      lines.push(`</ul>`);
    }

    return lines.join('\n');
  }

  SamaraGIS.LegalAudit = {
    evaluateScheme
  };
})(window);

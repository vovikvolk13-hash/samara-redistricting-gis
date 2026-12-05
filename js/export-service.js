/* ==========================================================================
   Модуль экспорта результатов:
   1. Схема объединенных одномандатных округов (GeoJSON для QGIS / ГИС)
   2. Базовая карта территорий с численностью избирателей (GeoJSON)
   3. Таблица распределения и метрик аудита (CSV с UTF-8 BOM для MS Excel)
   4. Официальный печатный отчет / PDF с векторной картой округов и заключением
   ========================================================================== */

(function (global) {
  'use strict';

  const SamaraGIS = (global.SamaraGIS = global.SamaraGIS || {});

  function triggerBlobDownload(content, mimeType, fileName) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 250);
  }

  function dateStamp() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /**
   * Экспорт готовой схемы округов (объединенные полигоны turf.union + атрибуты аудита) в GeoJSON.
   */
  function exportDistrictsGeoJson(auditResult) {
    if (!auditResult || !auditResult.districts || auditResult.districts.length === 0) {
      throw new Error('Сначала сформируйте схему избирательных округов.');
    }

    const features = auditResult.districts
      .filter((d) => d.mergedFeature)
      .map((d) => d.mergedFeature);

    const fc = {
      type: 'FeatureCollection',
      name: `samara_electoral_districts_K${auditResult.K}`,
      metadata: {
        standard: 'ст. 18 Федерального закона от 12.06.2002 № 67-ФЗ',
        generated_at: new Date().toISOString(),
        districts_count: auditResult.K,
        total_voters: auditResult.totalVoters,
        norm_voters: Math.round(auditResult.normVoters),
        max_allowed_deviation_pct: auditResult.maxDeviationPct,
        is_legally_compliant: auditResult.isFullyCompliant
      },
      features
    };

    triggerBlobDownload(
      JSON.stringify(fc, null, 2),
      'application/geo+json;charset=utf-8',
      `схема_округов_K${auditResult.K}_${dateStamp()}.geojson`
    );
  }

  /**
   * Экспорт базовой карты территорий (для автономной работы без Overpass API).
   */
  function exportBaseTerritoriesGeoJson(territories, rawFcForOffline) {
    // Если есть полный кеш (включая оба уровня 6 и 9), обогащаем текущими числами избирателей
    const features = territories.map((t) => {
      const f = JSON.parse(JSON.stringify(t.feature));
      f.properties = Object.assign({}, f.properties, {
        name: t.name,
        admin_level: t.adminLevel,
        voters: t.voters,
        isRemote: t.isRemote,
        assigned_district: t.district || null
      });
      return f;
    });

    // Дополнительно сохраняем исходный двухслойный набор, если нужно, но для удобства в ГИС отдаем активные полигоны
    const fc = {
      type: 'FeatureCollection',
      name: 'samara_base_territories',
      generated_at: new Date().toISOString(),
      features: features.length > 0 ? features : (rawFcForOffline ? rawFcForOffline.features : [])
    };

    triggerBlobDownload(
      JSON.stringify(fc, null, 2),
      'application/geo+json;charset=utf-8',
      `базовая_карта_территорий_${dateStamp()}.geojson`
    );
  }

  /**
   * Экспорт таблицы распределения округов в CSV с UTF-8 BOM (\uFEFF) и разделителем ';' для MS Excel.
   */
  function exportAuditCsv(auditResult) {
    if (!auditResult || !auditResult.districts || auditResult.districts.length === 0) {
      throw new Error('Сначала сформируйте схему избирательных округов.');
    }

    const escCsv = (val) => {
      const s = String(val === null || val === undefined ? '' : val).replace(/"/g, '""');
      return /[;"\n\r]/.test(s) ? `"${s}"` : s;
    };

    const headers = [
      '№ округа',
      'Наименование округа',
      'Численность избирателей',
      'Средняя норма представительства',
      'Отклонение (%)',
      'Допустимый предел (%)',
      'Связность территории (BFS)',
      'Площадь (км²)',
      'Периметр (км)',
      'Индекс компактности Полсби-Поппера (PP)',
      'Правовой статус (ст. 18 ФЗ № 67-ФЗ)',
      'Кол-во территорий',
      'Состав округа (входящие территории)'
    ];

    const rows = [headers.map(escCsv).join(';')];

    for (const d of auditResult.districts) {
      const sign = d.deviationPct > 0 ? '+' : '';
      rows.push(
        [
          d.id,
          `Одномандатный округ № ${d.id}`,
          d.voters,
          Math.round(auditResult.normVoters),
          `${sign}${d.deviationPct.toFixed(2).replace('.', ',')}%`,
          `±${d.allowedDevPct}%`,
          d.isContiguous ? 'Единая' : `Разрыв (${d.componentsCount} ч.)`,
          d.areaKm2.toFixed(2).replace('.', ','),
          d.perimeterKm.toFixed(2).replace('.', ','),
          d.polsbyPopper.toFixed(4).replace('.', ','),
          d.hasLegalViolation ? 'НАРУШЕНИЕ' : 'СООТВЕТСТВУЕТ',
          d.members.length,
          d.members.map((m) => `${m.name} (${m.voters})`).join(', ')
        ]
          .map(escCsv)
          .join(';')
      );
    }

    rows.push('');
    rows.push(
      [
        'ИТОГО / СВОДКА',
        auditResult.isFullyCompliant ? 'СХЕМА СООТВЕТСТВУЕТ ЗАКОНУ' : 'ТРЕБУЕТСЯ КОРРЕКТИРОВКА',
        auditResult.totalVoters,
        Math.round(auditResult.normVoters),
        `Макс: ${auditResult.maxAbsDevPct.toFixed(2).replace('.', ',')}%`,
        `±${auditResult.maxDeviationPct}%`,
        auditResult.legalViolations.some((v) => v.code === 'NON_CONTIGUOUS') ? 'Есть разрывы' : 'Все связны',
        '',
        '',
        `Средний PP: ${auditResult.avgPP.toFixed(3).replace('.', ',')}`,
        `Нарушений: ${auditResult.legalViolations.length}`,
        auditResult.totalTerritories,
        ''
      ]
        .map(escCsv)
        .join(';')
    );

    const csvWithBom = '\uFEFF' + rows.join('\r\n');
    triggerBlobDownload(
      csvWithBom,
      'text/csv;charset=utf-8',
      `распределение_округов_K${auditResult.K}_${dateStamp()}.csv`
    );
  }

  /**
   * Генерация четкой векторной SVG-карты округов для официального печатного отчета / PDF
   * с учетом широтной коррекции cos(lat) для Самарской области.
   */
  function buildDistrictsSvg(territories, auditResult) {
    const turf = global.turf;
    if (!territories.length) return '';

    let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
    for (const t of territories) {
      const [x1, y1, x2, y2] = t.bbox || turf.bbox(t.feature);
      if (x1 < minLon) minLon = x1;
      if (y1 < minLat) minLat = y1;
      if (x2 > maxLon) maxLon = x2;
      if (y2 > maxLat) maxLat = y2;
    }

    const midLat = (minLat + maxLat) * 0.5;
    const cosLat = Math.cos((midLat * Math.PI) / 180);
    const spanX = (maxLon - minLon) * cosLat || 1;
    const spanY = maxLat - minLat || 1;

    const svgW = 760;
    const pad = 24;
    const svgH = Math.round(((svgW - pad * 2) * spanY) / spanX + pad * 2);
    const scale = (svgW - pad * 2) / spanX;

    const projX = (lon) => (pad + (lon - minLon) * cosLat * scale).toFixed(1);
    const projY = (lat) => (svgH - pad - (lat - minLat) * scale).toFixed(1);

    function geomToPath(geom) {
      if (!geom) return '';
      const parts = [];
      const ringToD = (ring) => {
        if (!ring || ring.length < 3) return '';
        let d = `M${projX(ring[0][0])},${projY(ring[0][1])}`;
        for (let i = 1; i < ring.length; i++) {
          d += `L${projX(ring[i][0])},${projY(ring[i][1])}`;
        }
        return d + 'Z';
      };
      if (geom.type === 'Polygon') {
        for (const r of geom.coordinates) parts.push(ringToD(r));
      } else if (geom.type === 'MultiPolygon') {
        for (const p of geom.coordinates) {
          for (const r of p) parts.push(ringToD(r));
        }
      }
      return parts.join(' ');
    }

    const svgParts = [
      `<svg viewBox="0 0 ${svgW} ${svgH}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Карта схемы избирательных округов">`
    ];

    // 1. Внутренние территории с заливкой по округам
    for (const t of territories) {
      const dObj = auditResult.districts.find((d) => d.id === t.district);
      const fill = dObj ? dObj.color : '#cbd5e1';
      const dPath = geomToPath(t.feature.geometry);
      svgParts.push(
        `<path d="${dPath}" fill="${fill}" fill-opacity="0.45" stroke="#ffffff" stroke-width="0.8" fill-rule="evenodd" />`
      );
    }

    // 2. Жирные внешние границы объединенных округов
    for (const d of auditResult.districts) {
      if (!d.mergedFeature) continue;
      const dPath = geomToPath(d.mergedFeature.geometry);
      svgParts.push(
        `<path d="${dPath}" fill="none" stroke="${d.hasLegalViolation ? '#991b1b' : '#0f172a'}" stroke-width="2.1" stroke-linejoin="round" />`
      );
    }

    // 3. Номера округов в центроидах
    for (const d of auditResult.districts) {
      if (!d.labelCoords) continue;
      const cx = projX(d.labelCoords[0]);
      const cy = projY(d.labelCoords[1]);
      svgParts.push(
        `<g transform="translate(${cx},${cy})">`,
        `<circle r="12" fill="${d.hasLegalViolation ? '#b91c1c' : '#0f172a'}" stroke="#ffffff" stroke-width="2" />`,
        `<text x="0" y="4" text-anchor="middle" fill="#ffffff" font-size="11" font-weight="700" font-family="Arial, sans-serif">${d.id}</text>`,
        `</g>`
      );
    }

    svgParts.push(`</svg>`);
    return svgParts.join('');
  }

  /**
   * Формирование печатного документа «Проект схемы и заключение аудита» и вызов диалога печати / сохранения в PDF.
   */
  function printOfficialReport(territories, auditResult, containerEl) {
    if (!auditResult || !auditResult.districts || auditResult.districts.length === 0) {
      throw new Error('Сначала сформируйте схему избирательных округов для печати отчета.');
    }

    const nowStr = new Date().toLocaleString('ru-RU', {
      dateStyle: 'long',
      timeStyle: 'short'
    });

    const svgMarkup = buildDistrictsSvg(territories, auditResult);

    const rowsHtml = auditResult.districts
      .map((d) => {
        const sign = d.deviationPct > 0 ? '+' : '';
        return `
          <tr>
            <td><strong>№ ${d.id}</strong></td>
            <td>${d.members.map((m) => m.name).join(', ') || '—'}</td>
            <td style="text-align:right; font-weight:700;">${SamaraGIS.fmtInt(d.voters)}</td>
            <td style="text-align:right; color:${d.isPopulationValid ? '#166534' : '#991b1b'}; font-weight:700;">
              ${sign}${d.deviationPct.toFixed(2)}% (доп. ±${d.allowedDevPct}%)
            </td>
            <td>${d.isContiguous ? 'Единая' : `Разрыв (${d.componentsCount} ч.)`}</td>
            <td style="text-align:right;">${SamaraGIS.fmtDec(d.areaKm2, 1)} / ${SamaraGIS.fmtDec(d.perimeterKm, 1)}</td>
            <td style="text-align:right;">${d.polsbyPopper.toFixed(3)}</td>
          </tr>
        `;
      })
      .join('');

    containerEl.innerHTML = `
      <div class="print-doc-header">
        <div class="print-doc-kicker">Приложение к проекту решения об утверждении схемы одномандатных избирательных округов</div>
        <h1 class="print-doc-title">Проект схемы одномандатных избирательных округов (Самарская область) и заключение правового аудита</h1>
        <div class="print-doc-meta">
          <span><strong>Нормативная база:</strong> ст. 18 Федерального закона от 12.06.2002 № 67-ФЗ</span>
          <span><strong>Дата формирования:</strong> ${nowStr}</span>
          <span><strong>Источник границ:</strong> OpenStreetMap (ISO3166-2: RU-SAM)</span>
        </div>
      </div>

      <div class="print-status-box" style="color:${auditResult.isFullyCompliant ? '#166534' : '#991b1b'}; border-color:${auditResult.isFullyCompliant ? '#166534' : '#991b1b'};">
        ИТОГОВЫЙ СТАТУС ПРАВОВОГО АУДИТА: ${
          auditResult.isFullyCompliant
            ? 'СХЕМА СООТВЕТСТВУЕТ ТРЕБОВАНИЯМ СТ. 18 ФЗ № 67-ФЗ'
            : `ТРЕБУЕТСЯ КОРРЕКТИРОВКА (ВЫЯВЛЕНО НАРУШЕНИЙ: ${auditResult.legalViolations.length})`
        }
      </div>

      <div class="print-kpi-grid">
        <div class="print-kpi-item">
          <div class="print-kpi-label">Количество округов (K)</div>
          <div class="print-kpi-val">${auditResult.K}</div>
        </div>
        <div class="print-kpi-item">
          <div class="print-kpi-label">Всего избирателей</div>
          <div class="print-kpi-val">${SamaraGIS.fmtInt(auditResult.totalVoters)} чел.</div>
        </div>
        <div class="print-kpi-item">
          <div class="print-kpi-label">Средняя норма (СНП)</div>
          <div class="print-kpi-val">${SamaraGIS.fmtInt(auditResult.normVoters)} чел.</div>
        </div>
        <div class="print-kpi-item">
          <div class="print-kpi-label">Макс. откл. / Ср. PP</div>
          <div class="print-kpi-val">${auditResult.maxAbsDevPct.toFixed(2)}% / ${auditResult.avgPP.toFixed(3)}</div>
        </div>
      </div>

      <div class="print-map-svg-box">
        ${svgMarkup}
        <div style="font-size:8.5pt; color:#475569; margin-top:4px;">Картограмма одномандатных избирательных округов (жирным контуром выделены внешние границы объединенных округов)</div>
      </div>

      <h2 class="print-section-title">Ведомость распределения территорий и показателей одномандатных округов</h2>
      <table class="print-table">
        <thead>
          <tr>
            <th style="width:48px;">Округ</th>
            <th>Входящие муниципальные / внутригородские образования</th>
            <th style="width:82px;">Избиратели</th>
            <th style="width:105px;">Отклонение от СНП</th>
            <th style="width:74px;">Связность</th>
            <th style="width:88px;">S (км²) / P (км)</th>
            <th style="width:52px;">PP</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>

      <h2 class="print-section-title">Автоматизированная правовая справка</h2>
      <div class="print-legal-box">
        ${auditResult.legalOpinionHtml}
      </div>

      <div class="print-signatures">
        <div>Рабочая группа по определению схемы округов: _______________________</div>
        <div>Подпись / М.П.: _______________________</div>
      </div>
    `;

    global.print();
  }

  SamaraGIS.ExportService = {
    exportDistrictsGeoJson,
    exportBaseTerritoriesGeoJson,
    exportAuditCsv,
    printOfficialReport
  };
})(window);

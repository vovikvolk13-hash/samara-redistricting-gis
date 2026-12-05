/* ==========================================================================
   Главный контроллер интерфейса и интерактивной карты (Leaflet.js):
   - Управление слоями карты, всплывающими подсказками и карточками полигонов
   - Синхронизация таблицы избирателей, поиска и массового импорта CSV / Excel
   - Запуск асинхронного алгоритма нарезки и ручная доводка комиссией («Кисть»)
   - Мгновенный пересчет правового аудита по ст. 18 ФЗ № 67-ФЗ
   ========================================================================== */

(function (global) {
  'use strict';

  const SamaraGIS = (global.SamaraGIS = global.SamaraGIS || {});

  const state = {
    rawFeatureCollection: null, // Исходный набор из OSM / кеша / файла (включая admin_level 6 и 9)
    subdividedFeaturesOverride: null, // Временный набор при делении сверхкрупных районов на сектора
    meta: null,

    splitCities: true,
    territories: [],
    adj: [],
    sharedBorderKm: [],
    centroidDistKm: [],

    K: 5,
    maxDeviationPct: 10,
    allowRemote30Pct: true,
    minPolsbyPopper: 0.25,
    multiStarts: 5,

    hasScheme: false,
    lastAudit: null,

    isAlgoRunning: false,
    cancelAlgoRequested: false,

    manualBrushMode: false,
    activeBrushDistrict: 1,

    searchQuery: '',
    highlightedKey: null
  };

  // Ссылки на объекты Leaflet
  let map = null;
  let unitsLayerGroup = null;
  let mergedBordersLayerGroup = null;
  let centroidBadgesLayerGroup = null;
  const polygonLayersByKey = new Map();

  // Утилита экранирования HTML
  function escHtml(str) {
    return String(str === null || str === undefined ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Всплывающее уведомление (Toast)
  function showToast(text, durationMs = 3200) {
    const stack = document.getElementById('toastStack');
    if (!stack) return;
    const el = document.createElement('div');
    el.className = 'toast-msg';
    el.textContent = text;
    stack.appendChild(el);
    setTimeout(() => {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, durationMs);
  }

  // Добавление строки в журнал алгоритма
  function appendAlgoLog(level, text) {
    const box = document.getElementById('algoLogBox');
    if (!box) return;
    const row = document.createElement('div');
    row.className = `algo-log-entry ${level === 'ok' ? 'log-ok' : level === 'warn' ? 'log-warn' : level === 'err' ? 'log-err' : ''}`;
    const time = new Date().toLocaleTimeString('ru-RU', { hour12: false });
    row.textContent = `[${time}] ${text}`;
    box.appendChild(row);
    box.scrollTop = box.scrollHeight;
  }

  /**
   * Инициализация интерактивной карты Leaflet с подложкой OpenStreetMap.
   */
  function initMap() {
    map = global.L.map('map', {
      center: [53.42, 50.45],
      zoom: 7,
      zoomSnap: 0.25,
      preferCanvas: false
    });

    const osmStandard = global.L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 18,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">Участники OpenStreetMap</a>'
    });

    const cartoLight = global.L.tileLayer('https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', {
      maxZoom: 18,
      attribution: '&copy; OpenStreetMap &copy; CARTO'
    });

    osmStandard.addTo(map);
    global.L.control
      .layers(
        {
          'OpenStreetMap (стандартная)': osmStandard,
          'Светлая картографическая (контрастная)': cartoLight
        },
        null,
        { position: 'bottomleft' }
      )
      .addTo(map);

    global.L.control.scale({ metric: true, imperial: false, position: 'bottomleft' }).addTo(map);

    // Создаем именованные панели (panes), чтобы жирные контуры округов всегда лежали поверх заливки, но не перехватывали клики
    map.createPane('unitsPane');
    map.getPane('unitsPane').style.zIndex = 410;

    map.createPane('mergedBordersPane');
    map.getPane('mergedBordersPane').style.zIndex = 440;
    map.getPane('mergedBordersPane').style.pointerEvents = 'none';

    map.createPane('districtBadgesPane');
    map.getPane('districtBadgesPane').style.zIndex = 620;
    map.getPane('districtBadgesPane').style.pointerEvents = 'none';

    unitsLayerGroup = global.L.layerGroup().addTo(map);
    mergedBordersLayerGroup = global.L.layerGroup().addTo(map);
    centroidBadgesLayerGroup = global.L.layerGroup().addTo(map);
  }

  /**
   * Переключение вкладок боковой панели.
   */
  function switchTab(tabId) {
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      const isTarget = btn.getAttribute('data-tab') === tabId;
      btn.classList.toggle('active', isTarget);
      btn.setAttribute('aria-selected', isTarget ? 'true' : 'false');
    });
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === tabId);
    });
  }

  /**
   * Проверяет, имеются ли в исходном наборе полигоны внутригородских районов (admin_level="9").
   */
  function hasLvl9InRawData() {
    if (!state.rawFeatureCollection || !Array.isArray(state.rawFeatureCollection.features)) {
      return false;
    }
    return state.rawFeatureCollection.features.some(
      (f) => String((f.properties && f.properties.admin_level) || '') === '9'
    );
  }

  /**
   * Пересборка активного набора территорий и графа смежности после загрузки границ
   * или переключения детализации крупных городов (admin_level 6 <-> 9).
   */
  function rebuildActiveTerritories(options = {}) {
    const { fitMap = false, autoFillDemoIfZero = false } = options;
    if (!state.rawFeatureCollection) return;

    const savedVoters = SamaraGIS.OsmLoader.loadVotersState();
    const activeFeatures = state.subdividedFeaturesOverride
      ? state.subdividedFeaturesOverride
      : SamaraGIS.OsmLoader.selectActiveFeatures(state.rawFeatureCollection, state.splitCities);

    const built = SamaraGIS.GeoGraph.buildTerritoriesAndGraph(activeFeatures, savedVoters);

    state.territories = built.territories;
    state.adj = built.adj;
    state.sharedBorderKm = built.sharedBorderKm;
    state.centroidDistKm = built.centroidDistKm;
    state.hasScheme = false;
    state.lastAudit = null;

    document.getElementById('sectorSubdivisionNotice').style.display =
      state.subdividedFeaturesOverride ? 'block' : 'none';

    for (const lg of built.logs) {
      appendAlgoLog(lg.level, lg.text);
    }

    // Если численность еще не задана совсем (первый запуск) — заполняем демо-данными Самарской области
    const currentSum = state.territories.reduce((s, t) => s + t.voters, 0);
    if (autoFillDemoIfZero && currentSum === 0) {
      fillDemoVotersData(true);
    }

    renderTerritoriesTable();
    renderMapPolygons(fitMap);
    updateHeaderAndPreCheck();
    renderBrushPalettes();
    resetAuditPanelToNeutral();
  }

  /**
   * Заполнение ориентировочными данными об избирателях (демо-набор для Самарской области
   * или пропорционально площади/типу территории для произвольного региона).
   */
  function fillDemoVotersData(silent = false) {
    let matchedCount = 0;
    for (const t of state.territories) {
      const demo = SamaraGIS.findDemoEntry({ osmId: t.osmId, name: t.name });
      if (demo) {
        t.voters = demo.voters;
        matchedCount++;
      } else if (!t.voters || t.voters <= 0) {
        // Если загружен сторонний регион или кастомный сектор — реалистичная оценка по плотности
        const isUrban = /город|округ|район\s+г/i.test(t.name) && t.areaKm2 < 450;
        const est = isUrban
          ? Math.round(35000 + t.areaKm2 * 420)
          : Math.round(8000 + Math.sqrt(Math.max(10, t.areaKm2)) * 480);
        t.voters = Math.max(3500, Math.round(est / 100) * 100);
      }
    }

    SamaraGIS.OsmLoader.saveVotersState(state.territories);
    renderTerritoriesTable();
    refreshPolygonStylesAndTooltips();
    updateHeaderAndPreCheck();
    if (state.hasScheme) {
      recalculateAuditAndRedrawDistricts();
    }
    if (!silent) {
      showToast(
        matchedCount > 0
          ? `Заполнена ориентировочная численность избирателей (${state.territories.length} терр.)`
          : `Рассчитана оценочная численность для ${state.territories.length} территорий`
      );
    }
  }

  /**
   * Стилизация полигона отдельной территории на карте.
   */
  function getTerritoryStyle(t, isHovered = false) {
    const isHighlighted = state.highlightedKey === t.key;
    if (t.district && t.district >= 1 && t.district <= state.K) {
      const color =
        SamaraGIS.DISTRICT_COLORS[(t.district - 1) % SamaraGIS.DISTRICT_COLORS.length];
      return {
        pane: 'unitsPane',
        color: isHovered || isHighlighted ? '#0f172a' : '#ffffff',
        weight: isHovered || isHighlighted ? 2.6 : 1.1,
        opacity: 0.95,
        fillColor: color,
        fillOpacity: isHovered ? 0.68 : 0.48
      };
    }

    return {
      pane: 'unitsPane',
      color: isHovered || isHighlighted ? '#1d4ed8' : '#475569',
      weight: isHovered || isHighlighted ? 2.5 : 1.2,
      opacity: 0.88,
      fillColor: t.voters > 0 ? '#60a5fa' : '#94a3b8',
      fillOpacity: isHovered ? 0.42 : 0.22
    };
  }

  /**
   * HTML-содержимое всплывающей подсказки (tooltip) при наведении курсора на полигон.
   */
  function buildTooltipHtml(t) {
    const districtStr = t.district ? `Округ № ${t.district}` : 'Не распределена';
    const remoteStr = t.isRemote
      ? '<div style="color:#fde047; font-size:11px;">⚑ Труднодоступная / отдаленная (±30%)</div>'
      : '';
    return `
      <div>
        <div style="font-weight:700; margin-bottom:2px;">${escHtml(t.name)}</div>
        <div>Избирателей: <strong>${SamaraGIS.fmtInt(t.voters)}</strong> чел.</div>
        <div>Назначение: <strong>${districtStr}</strong></div>
        <div style="color:#cbd5e1; font-size:11px;">S: ${SamaraGIS.fmtDec(t.areaKm2, 1)} км² • Соседей: ${state.adj[t.index] ? state.adj[t.index].length : 0}</div>
        ${remoteStr}
      </div>
    `;
  }

  /**
   * Открывает аккуратную интерактивную карточку территории при клике на полигон карты.
   */
  function openTerritoryPopup(t, latlng) {
    const districtOptions = [`<option value="0" ${!t.district ? 'selected' : ''}>— Не распределена —</option>`];
    for (let d = 1; d <= state.K; d++) {
      districtOptions.push(
        `<option value="${d}" ${t.district === d ? 'selected' : ''}>Округ № ${d}</option>`
      );
    }

    const container = document.createElement('div');
    container.className = 'popup-territory-card';
    container.innerHTML = `
      <h4>${escHtml(t.name)}</h4>
      <div class="popup-meta">
        Уровень OSM: admin_level=${escHtml(t.adminLevel)} • Площадь: ${SamaraGIS.fmtDec(t.areaKm2, 1)} км² • Периметр: ${SamaraGIS.fmtDec(t.perimeterKm, 1)} км
      </div>
      <div class="popup-field">
        <label>Численность избирателей (чел.):</label>
        <input type="number" class="form-control popup-voters-input" min="0" step="10" value="${t.voters}" />
      </div>
      <div class="popup-field">
        <label style="display:flex; align-items:center; gap:6px; cursor:pointer; font-weight:500;">
          <input type="checkbox" class="popup-remote-chk" ${t.isRemote ? 'checked' : ''} />
          <span>Труднодоступная местность (допуск ±30%)</span>
        </label>
      </div>
      <div class="popup-field">
        <label>Одномандатный округ (ручной перенос):</label>
        <select class="form-select popup-district-sel">${districtOptions.join('')}</select>
      </div>
      <div style="display:flex; justify-content:flex-end; gap:6px; margin-top:8px;">
        <button type="button" class="btn btn-primary btn-sm popup-save-btn">Применить</button>
      </div>
    `;

    const popup = global.L.popup({ maxWidth: 310 })
      .setLatLng(latlng)
      .setContent(container)
      .openOn(map);

    const inputVoters = container.querySelector('.popup-voters-input');
    const chkRemote = container.querySelector('.popup-remote-chk');
    const selDistrict = container.querySelector('.popup-district-sel');
    const btnSave = container.querySelector('.popup-save-btn');

    const commitChanges = (closeAfter) => {
      const newVoters = Math.max(0, Math.round(Number(inputVoters.value) || 0));
      const newRemote = Boolean(chkRemote.checked);
      const newDist = Number(selDistrict.value) || null;

      t.voters = newVoters;
      t.isRemote = newRemote;
      if (newDist !== t.district) {
        t.district = newDist;
        if (newDist) state.hasScheme = true;
      }

      SamaraGIS.OsmLoader.saveVotersState(state.territories);
      renderTerritoriesTable();
      updateHeaderAndPreCheck();

      if (state.hasScheme || state.territories.some((u) => u.district)) {
        state.hasScheme = true;
        recalculateAuditAndRedrawDistricts();
      } else {
        refreshPolygonStylesAndTooltips();
      }

      if (closeAfter) map.closePopup(popup);
      showToast(`Обновлено: ${t.name}`);
    };

    btnSave.addEventListener('click', () => commitChanges(true));
    inputVoters.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter') commitChanges(true);
    });
  }

  /**
   * Отрисовка полигонов всех территорий на карте (сортировка по убыванию площади,
   * чтобы анклавы вроде Кинеля, Чапаевска, Похвистнево всегда лежали поверх окружающих районов!).
   */
  function renderMapPolygons(fitBounds = false) {
    unitsLayerGroup.clearLayers();
    polygonLayersByKey.clear();

    const sortedByAreaDesc = state.territories
      .slice()
      .sort((a, b) => b.areaM2 - a.areaM2);

    const allLatLngBounds = [];

    for (const t of sortedByAreaDesc) {
      const layer = global.L.geoJSON(t.feature, {
        pane: 'unitsPane',
        style: () => getTerritoryStyle(t, false)
      });

      layer.bindTooltip(buildTooltipHtml(t), {
        sticky: true,
        direction: 'auto',
        className: 'gis-tooltip'
      });

      layer.on('mouseover', () => {
        layer.setStyle(getTerritoryStyle(t, true));
      });

      layer.on('mouseout', () => {
        layer.setStyle(getTerritoryStyle(t, false));
      });

      layer.on('click', (ev) => {
        if (state.manualBrushMode) {
          applyManualBrushTransfer(t);
        } else {
          openTerritoryPopup(t, ev.latlng);
        }
      });

      layer.addTo(unitsLayerGroup);
      polygonLayersByKey.set(t.key, layer);

      try {
        const b = layer.getBounds();
        if (b && b.isValid()) allLatLngBounds.push(b);
      } catch (_) {
        // ignore invalid bounds
      }
    }

    if (fitBounds && allLatLngBounds.length > 0) {
      fitRegionOnMap();
    }
  }

  function fitRegionOnMap() {
    let combined = null;
    for (const layer of polygonLayersByKey.values()) {
      const b = layer.getBounds();
      if (b && b.isValid()) {
        combined = combined ? combined.extend(b) : global.L.latLngBounds(b.getSouthWest(), b.getNorthEast());
      }
    }
    if (combined && combined.isValid()) {
      map.fitBounds(combined, { padding: [22, 22] });
    }
  }

  function refreshPolygonStylesAndTooltips() {
    for (const t of state.territories) {
      const layer = polygonLayersByKey.get(t.key);
      if (layer) {
        layer.setStyle(getTerritoryStyle(t, false));
        layer.setTooltipContent(buildTooltipHtml(t));
      }
    }
  }

  /**
   * Ручной перенос территории в выбранный округ-кисть («Ручная доводка комиссией»).
   */
  function applyManualBrushTransfer(t) {
    const targetD = state.activeBrushDistrict;
    if (!targetD || targetD < 1 || targetD > state.K) return;
    if (t.district === targetD) {
      showToast(`«${t.name}» уже входит в Округ № ${targetD}`, 1800);
      return;
    }
    const prevD = t.district;
    t.district = targetD;
    state.hasScheme = true;
    recalculateAuditAndRedrawDistricts();
    showToast(
      `«${t.name}»: ${prevD ? `Округ № ${prevD} → ` : ''}Округ № ${targetD}`,
      2200
    );
  }

  /**
   * Отрисовка объединенных внешних границ округов (turf.union), номеров в центроидах и легенды.
   */
  function renderMergedDistrictLayers(audit) {
    mergedBordersLayerGroup.clearLayers();
    centroidBadgesLayerGroup.clearLayers();

    if (!audit || !state.hasScheme) {
      document.getElementById('mapLegend').style.display = 'none';
      return;
    }

    const showBorders = document.getElementById('chkShowMergedBorders').checked;
    const showBadges = document.getElementById('chkShowCentroidBadges').checked;

    if (showBorders) {
      for (const d of audit.districts) {
        if (!d.mergedFeature) continue;
        // Белая подложка контура + контрастный внешний контур объединенного округа
        global.L.geoJSON(d.mergedFeature, {
          pane: 'mergedBordersPane',
          interactive: false,
          style: {
            color: '#ffffff',
            weight: 5.0,
            opacity: 0.75,
            fill: false
          }
        }).addTo(mergedBordersLayerGroup);

        global.L.geoJSON(d.mergedFeature, {
          pane: 'mergedBordersPane',
          interactive: false,
          style: {
            color: d.hasLegalViolation ? '#b91c1c' : '#0f172a',
            weight: 2.8,
            opacity: 0.96,
            dashArray: d.hasLegalViolation ? '7, 5' : null,
            fill: false
          }
        }).addTo(mergedBordersLayerGroup);
      }
    }

    if (showBadges) {
      for (const d of audit.districts) {
        if (!d.labelCoords) continue;
        const [lon, lat] = d.labelCoords;
        const icon = global.L.divIcon({
          className: 'district-centroid-marker',
          html: `<div class="district-badge-pin ${d.hasLegalViolation ? 'pin-violation' : ''}" style="border-color:${d.color};">№${d.id}</div>`,
          iconSize: [40, 30],
          iconAnchor: [20, 15]
        });
        global.L.marker([lat, lon], {
          pane: 'districtBadgesPane',
          icon,
          interactive: false
        }).addTo(centroidBadgesLayerGroup);
      }
    }

    // Обновление легенды округов в правом нижнем углу карты
    const legendBox = document.getElementById('mapLegend');
    const legendItems = document.getElementById('mapLegendItems');
    legendBox.style.display = 'block';
    legendItems.innerHTML = audit.districts
      .map((d) => {
        const sign = d.deviationPct > 0 ? '+' : '';
        const devColor = d.hasLegalViolation ? '#b91c1c' : '#166534';
        return `
          <div class="legend-item" data-focus-district="${d.id}" title="Нажмите, чтобы приблизить Округ № ${d.id}">
            <span class="legend-left">
              <span class="legend-color" style="background:${d.color};"></span>
              <strong>Округ № ${d.id}</strong>
            </span>
            <span class="num" style="color:${devColor}; font-weight:700;">
              ${SamaraGIS.fmtInt(d.voters)} (${sign}${d.deviationPct.toFixed(1)}%)
            </span>
          </div>
        `;
      })
      .join('');

    legendItems.querySelectorAll('[data-focus-district]').forEach((el) => {
      el.addEventListener('click', () => {
        focusDistrictOnMap(Number(el.getAttribute('data-focus-district')));
      });
    });
  }

  function focusDistrictOnMap(districtId) {
    if (!state.lastAudit) return;
    const d = state.lastAudit.districts.find((item) => item.id === districtId);
    if (!d || !d.mergedFeature) return;
    const tmp = global.L.geoJSON(d.mergedFeature);
    const b = tmp.getBounds();
    if (b && b.isValid()) {
      map.fitBounds(b, { padding: [36, 36] });
    }
  }

  /**
   * Отрисовка левой таблицы территорий с мгновенным поиском и редактированием.
   */
  function renderTerritoriesTable() {
    const tbody = document.getElementById('territoriesTableBody');
    const q = state.searchQuery.trim().toLowerCase();

    const filtered = state.territories
      .slice()
      .sort((a, b) => b.voters - a.voters || a.name.localeCompare(b.name, 'ru'))
      .filter((t) => !q || t.name.toLowerCase().includes(q));

    document.getElementById('badgeUnitsCount').textContent = String(state.territories.length);

    if (filtered.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="3" style="text-align:center; color:#64748b; padding:14px;">
            Ничего не найдено по запросу «${escHtml(state.searchQuery)}»
          </td>
        </tr>
      `;
      return;
    }

    tbody.innerHTML = filtered
      .map((t) => {
        const distBadge = t.district
          ? `<span style="display:inline-block; width:8px; height:8px; border-radius:2px; background:${SamaraGIS.DISTRICT_COLORS[(t.district - 1) % SamaraGIS.DISTRICT_COLORS.length]}; margin-right:4px;"></span>Округ №${t.district} • `
          : '';
        return `
          <tr data-unit-key="${escHtml(t.key)}" class="${state.highlightedKey === t.key ? 'row-highlighted' : ''}">
            <td class="territory-name-cell" data-zoom-key="${escHtml(t.key)}">
              ${escHtml(t.name)}
              <span class="territory-subtag">${distBadge}${SamaraGIS.fmtDec(t.areaKm2, 0)} км² • ур. ${escHtml(t.adminLevel)}</span>
            </td>
            <td style="text-align:right;">
              <input
                type="number"
                class="voter-input"
                min="0"
                step="100"
                data-voter-key="${escHtml(t.key)}"
                value="${t.voters}"
                aria-label="Численность избирателей ${escHtml(t.name)}"
              />
            </td>
            <td style="text-align:center;">
              <input
                type="checkbox"
                data-remote-key="${escHtml(t.key)}"
                ${t.isRemote ? 'checked' : ''}
                title="Труднодоступная/отдаленная местность (допуск ±30%)"
              />
            </td>
          </tr>
        `;
      })
      .join('');

    // Клик по названию территории — центрирование карты и подсветка полигона
    tbody.querySelectorAll('[data-zoom-key]').forEach((cell) => {
      cell.addEventListener('click', () => {
        const key = cell.getAttribute('data-zoom-key');
        const t = state.territories.find((item) => item.key === key);
        const layer = polygonLayersByKey.get(key);
        if (t && layer) {
          state.highlightedKey = key;
          refreshPolygonStylesAndTooltips();
          const b = layer.getBounds();
          if (b && b.isValid()) map.fitBounds(b, { maxZoom: 11, padding: [45, 45] });
          openTerritoryPopup(t, global.L.latLng(t.labelPoint[1], t.labelPoint[0]));
        }
      });
    });

    // Ввод числа избирателей в таблице
    tbody.querySelectorAll('[data-voter-key]').forEach((inp) => {
      inp.addEventListener('change', () => {
        const key = inp.getAttribute('data-voter-key');
        const t = state.territories.find((item) => item.key === key);
        if (!t) return;
        t.voters = Math.max(0, Math.round(Number(inp.value) || 0));
        inp.value = String(t.voters);
        SamaraGIS.OsmLoader.saveVotersState(state.territories);
        updateHeaderAndPreCheck();
        if (state.hasScheme) recalculateAuditAndRedrawDistricts();
        else refreshPolygonStylesAndTooltips();
      });
    });

    // Чекбокс труднодоступной / отдаленной местности (±30%)
    tbody.querySelectorAll('[data-remote-key]').forEach((chk) => {
      chk.addEventListener('change', () => {
        const key = chk.getAttribute('data-remote-key');
        const t = state.territories.find((item) => item.key === key);
        if (!t) return;
        t.isRemote = Boolean(chk.checked);
        SamaraGIS.OsmLoader.saveVotersState(state.territories);
        updateHeaderAndPreCheck();
        if (state.hasScheme) recalculateAuditAndRedrawDistricts();
        else refreshPolygonStylesAndTooltips();
      });
    });
  }

  /**
   * Обновление верхних KPI и блока Pre-check математической выполнимости.
   */
  function updateHeaderAndPreCheck() {
    const totalVoters = state.territories.reduce((s, t) => s + (Number(t.voters) || 0), 0);
    const norm = state.K > 0 ? totalVoters / state.K : 0;

    document.getElementById('hdrTerritoriesCount').textContent = `${state.territories.length} ед.`;
    document.getElementById('hdrTotalVoters').textContent = `${SamaraGIS.fmtInt(totalVoters)} чел.`;
    document.getElementById('hdrNormVoters').textContent =
      totalVoters > 0 ? `${SamaraGIS.fmtInt(norm)} / окр.` : '—';

    document.getElementById('badgeKCount').textContent = String(state.K);
    document.getElementById('lblKNormPreview').textContent =
      totalVoters > 0 ? `СНП: ${SamaraGIS.fmtInt(norm)} изб.` : 'СНП: —';

    const pre = SamaraGIS.RedistrictingEngine.runPreCheck({
      territories: state.territories,
      K: state.K,
      maxDeviationPct: state.maxDeviationPct,
      allowRemote30Pct: state.allowRemote30Pct,
      splitCities: state.splitCities,
      hasLvl9Available: hasLvl9InRawData()
    });

    const box = document.getElementById('preCheckBox');
    if (pre.feasible) {
      const minCor = Math.round(pre.norm * (1 - state.maxDeviationPct / 100));
      const maxCor = Math.round(pre.norm * (1 + state.maxDeviationPct / 100));
      box.className = 'alert-box alert-ok';
      box.innerHTML = `
        <strong>✓ Pre-check пройден:</strong> ни одна неделимая территория не превышает верхний предел округа.
        Коридор нормы (±${state.maxDeviationPct}%): <strong>${SamaraGIS.fmtInt(minCor)} – ${SamaraGIS.fmtInt(maxCor)}</strong> изб.
      `;
    } else if (pre.fatal) {
      box.className = 'alert-box alert-err';
      box.innerHTML = `<strong>✕ Внимание:</strong> ${escHtml(pre.reason)}`;
    } else {
      box.className = 'alert-box alert-warn';
      let actionBtnHtml = '';
      if (pre.suggestSplitCities) {
        actionBtnHtml = `
          <div style="margin-top:8px;">
            <button type="button" class="btn btn-primary btn-sm" id="btnPreCheckEnableSplit">
              Включить деление городов на внутригородские районы (admin_level=&quot;9&quot;)
            </button>
          </div>
        `;
      } else if (pre.suggestSubdivideSectors) {
        actionBtnHtml = `
          <div style="margin-top:8px; display:flex; flex-wrap:wrap; gap:6px;">
            <button type="button" class="btn btn-primary btn-sm" id="btnPreCheckSubdivideSectors">
              Разбить сверхкрупные районы на избирательные сектора (для K = ${state.K})
            </button>
            <button type="button" class="btn btn-sm" id="btnPreCheckSetFeasibleK">
              Установить K = ${pre.maxFeasibleK}
            </button>
          </div>
        `;
      }
      box.innerHTML = `<strong>⚠ Предупреждение Pre-check:</strong> ${escHtml(pre.reason)}${actionBtnHtml}`;

      const btnSplit = document.getElementById('btnPreCheckEnableSplit');
      if (btnSplit) {
        btnSplit.addEventListener('click', () => {
          document.getElementById('chkSplitCities').checked = true;
          state.splitCities = true;
          state.subdividedFeaturesOverride = null;
          rebuildActiveTerritories({ fitMap: false, autoFillDemoIfZero: true });
          showToast('Включено деление Самары и Тольятти на внутригородские районы (admin_level=9)');
        });
      }

      const btnSubdivide = document.getElementById('btnPreCheckSubdivideSectors');
      if (btnSubdivide) {
        btnSubdivide.addEventListener('click', () => {
          applyUrbanSectorSubdivisionForLargeK();
        });
      }

      const btnSetK = document.getElementById('btnPreCheckSetFeasibleK');
      if (btnSetK) {
        btnSetK.addEventListener('click', () => {
          setDistrictsK(pre.maxFeasibleK);
        });
      }
    }
  }

  /**
   * Геометрическое разбиение сверхкрупных городских районов на подсектора для больших K (например, K=25).
   */
  function applyUrbanSectorSubdivisionForLargeK() {
    const baseFeatures = SamaraGIS.OsmLoader.selectActiveFeatures(
      state.rawFeatureCollection,
      true
    );
    const totalVoters = state.territories.reduce((s, t) => s + t.voters, 0);
    const norm = totalVoters / state.K;
    const maxAllowedUnit = norm * (1 + state.maxDeviationPct / 100) * 0.92;

    const currentByName = new Map(state.territories.map((t) => [t.name, t.voters]));

    const subdivided = SamaraGIS.GeoGraph.subdivideOversizedFeatures(
      baseFeatures,
      (f) => {
        if (currentByName.has(f.properties.name)) return currentByName.get(f.properties.name);
        const demo = SamaraGIS.findDemoEntry(f.properties);
        return demo ? demo.voters : Number(f.properties.voters) || 25000;
      },
      maxAllowedUnit
    );

    state.splitCities = true;
    document.getElementById('chkSplitCities').checked = true;
    state.subdividedFeaturesOverride = subdivided;
    rebuildActiveTerritories({ fitMap: false, autoFillDemoIfZero: false });
    showToast(`Крупные районы разделены на избирательные сектора (всего единиц: ${state.territories.length})`);
  }

  /**
   * Отрисовка палитры округов-кистей (в панели «2. Нарезка» и в плавающем окне на карте).
   */
  function renderBrushPalettes() {
    if (state.activeBrushDistrict > state.K) {
      state.activeBrushDistrict = 1;
    }

    const buildHtml = () => {
      const items = [];
      for (let d = 1; d <= state.K; d++) {
        const color = SamaraGIS.DISTRICT_COLORS[(d - 1) % SamaraGIS.DISTRICT_COLORS.length];
        const auditDist =
          state.lastAudit && state.lastAudit.districts
            ? state.lastAudit.districts.find((x) => x.id === d)
            : null;
        const devLabel = auditDist
          ? ` (${auditDist.deviationPct > 0 ? '+' : ''}${auditDist.deviationPct.toFixed(1)}%)`
          : '';
        items.push(`
          <button type="button" class="brush-swatch ${state.activeBrushDistrict === d ? 'active' : ''}" data-brush-id="${d}">
            <span class="swatch-dot" style="background:${color};"></span>
            <span>№${d}${devLabel}</span>
          </button>
        `);
      }
      return items.join('');
    };

    const html = buildHtml();
    const sidebarSwatches = document.getElementById('brushSwatches');
    const floatingSwatches = document.getElementById('floatingBrushSwatches');
    sidebarSwatches.innerHTML = html;
    floatingSwatches.innerHTML = html;

    const bindClicks = (root) => {
      root.querySelectorAll('[data-brush-id]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.activeBrushDistrict = Number(btn.getAttribute('data-brush-id'));
          if (!state.manualBrushMode) {
            setManualBrushMode(true);
          } else {
            renderBrushPalettes();
          }
        });
      });
    };

    bindClicks(sidebarSwatches);
    bindClicks(floatingSwatches);
  }

  function setManualBrushMode(enabled) {
    state.manualBrushMode = Boolean(enabled);
    document.getElementById('chkManualBrushMode').checked = state.manualBrushMode;
    document.getElementById('floatingBrushBanner').style.display = state.manualBrushMode
      ? 'block'
      : 'none';
    if (state.manualBrushMode && map) {
      map.closePopup();
    }
    renderBrushPalettes();
  }

  /**
   * Сброс вкладки правового аудита до первого расчета схемы.
   */
  function resetAuditPanelToNeutral() {
    const hdrBadge = document.getElementById('hdrLegalBadge');
    hdrBadge.className = 'header-status-badge';
    hdrBadge.innerHTML = '<span>Правовой статус: не рассчитан</span>';

    const tabBadge = document.getElementById('badgeAuditState');
    tabBadge.className = 'tab-badge';
    tabBadge.textContent = '—';

    const banner = document.getElementById('auditMainBanner');
    banner.className = 'audit-banner banner-neutral';
    document.getElementById('auditBannerTitle').textContent =
      'Схема избирательных округов еще не сформирована';
    document.getElementById('auditBannerSub').textContent =
      'Запустите нарезку во вкладке «2. Нарезка»';

    renderMergedDistrictLayers(null);
  }

  /**
   * Полный пересчет правового аудита (ст. 18 ФЗ № 67-ФЗ) и обновление карты и таблиц.
   */
  function recalculateAuditAndRedrawDistricts() {
    const audit = SamaraGIS.LegalAudit.evaluateScheme({
      territories: state.territories,
      adj: state.adj,
      K: state.K,
      maxDeviationPct: state.maxDeviationPct,
      allowRemote30Pct: state.allowRemote30Pct,
      minPolsbyPopper: state.minPolsbyPopper,
      splitCities: state.splitCities
    });

    state.lastAudit = audit;

    refreshPolygonStylesAndTooltips();
    renderMergedDistrictLayers(audit);
    renderTerritoriesTable();
    renderBrushPalettes();
    renderAuditPanel(audit);
  }

  /**
   * Обновление панели «3. Правовой аудит» и индикаторов шапки.
   */
  function renderAuditPanel(audit) {
    const hdrBadge = document.getElementById('hdrLegalBadge');
    const tabBadge = document.getElementById('badgeAuditState');
    const banner = document.getElementById('auditMainBanner');

    if (audit.isFullyCompliant) {
      hdrBadge.className = 'header-status-badge status-ok';
      hdrBadge.innerHTML = '<span>✓ СООТВЕТСТВУЕТ СТ. 18 ФЗ № 67-ФЗ</span>';

      tabBadge.className = 'tab-badge badge-ok';
      tabBadge.textContent = 'ОК';

      banner.className = 'audit-banner banner-ok';
      document.getElementById('auditBannerTitle').textContent =
        '✓ СООТВЕТСТВУЕТ ЗАКОНУ (ст. 18 ФЗ № 67-ФЗ)';
      document.getElementById('auditBannerSub').textContent =
        `Нарушений: 0 • Все ${audit.K} окр. в норме`;
    } else {
      hdrBadge.className = 'header-status-badge status-err';
      hdrBadge.innerHTML = `<span>✕ ТРЕБУЕТСЯ КОРРЕКТИРОВКА (${audit.legalViolations.length})</span>`;

      tabBadge.className = 'tab-badge badge-err';
      tabBadge.textContent = String(audit.legalViolations.length);

      banner.className = 'audit-banner banner-err';
      document.getElementById('auditBannerTitle').textContent =
        '✕ ТРЕБУЕТСЯ КОРРЕКТИРОВКА';
      document.getElementById('auditBannerSub').textContent =
        `Нарушений ст. 18 ФЗ № 67-ФЗ: ${audit.legalViolations.length}`;
    }

    document.getElementById('audNormVal').textContent = `${SamaraGIS.fmtInt(audit.normVoters)} чел.`;
    document.getElementById('audTolLabel').textContent = String(audit.maxDeviationPct);
    document.getElementById('audCorridorVal').textContent =
      `${SamaraGIS.fmtInt(audit.minAllowedStd)} – ${SamaraGIS.fmtInt(audit.maxAllowedStd)}`;
    document.getElementById('audMaxDevVal').textContent = `${audit.maxAbsDevPct.toFixed(2)}%`;
    document.getElementById('audAvgPPVal').textContent = audit.avgPP.toFixed(3);

    const tbody = document.getElementById('auditDistrictsTableBody');
    tbody.innerHTML = audit.districts
      .map((d) => {
        const sign = d.deviationPct > 0 ? '+' : '';
        const devPillClass = d.isPopulationValid ? 'pill-ok' : 'pill-err';
        const contigPillClass = d.isContiguous ? 'pill-ok' : 'pill-err';
        const ppPillClass = d.isCompactEnough ? 'pill-ok' : 'pill-warn';
        const membersList = d.members.map((m) => m.name).join(', ') || 'Пустой округ';

        return `
          <tr data-audit-district="${d.id}" style="cursor:pointer;" title="Нажмите, чтобы показать Округ № ${d.id} на карте">
            <td>
              <div style="display:flex; align-items:center; gap:5px; font-weight:700;">
                <span style="width:10px; height:10px; border-radius:3px; background:${d.color}; display:inline-block; flex-shrink:0;"></span>
                <span>Округ № ${d.id}</span>
                <span style="font-weight:400; color:#64748b; font-size:10.5px;">(${d.members.length})</span>
              </div>
              <div style="font-size:10.5px; color:#475569; margin-top:2px; line-height:1.3;">
                ${escHtml(membersList)}
              </div>
            </td>
            <td style="text-align:right;" class="num">
              <div style="font-weight:700; font-size:11.5px;">${SamaraGIS.fmtInt(d.voters)}</div>
              <span class="status-pill ${devPillClass}" title="Допуск ±${d.allowedDevPct}%">
                ${sign}${d.deviationPct.toFixed(2)}%
              </span>
            </td>
            <td style="text-align:center;">
              <span class="status-pill ${contigPillClass}">
                ${d.isContiguous ? 'Единая' : `Разрыв (${d.componentsCount})`}
              </span>
            </td>
            <td style="text-align:right; font-size:10.5px; line-height:1.3;" class="num">
              <div>${SamaraGIS.fmtDec(d.areaKm2, 0)} км²</div>
              <div style="color:#64748b;">P: ${SamaraGIS.fmtDec(d.perimeterKm, 0)} км</div>
              <span class="status-pill ${ppPillClass}" style="margin-top:2px;">
                PP ${d.polsbyPopper.toFixed(2)}
              </span>
            </td>
          </tr>
        `;
      })
      .join('');

    tbody.querySelectorAll('[data-audit-district]').forEach((row) => {
      row.addEventListener('click', () => {
        focusDistrictOnMap(Number(row.getAttribute('data-audit-district')));
      });
    });

    document.getElementById('legalOpinionContainer').innerHTML = audit.legalOpinionHtml;
  }

  /**
   * Запуск алгоритма автоматической нарезки округов (асинхронно с прогресс-баром).
   */
  async function handleRunAlgorithm() {
    if (state.isAlgoRunning) return;

    const pre = SamaraGIS.RedistrictingEngine.runPreCheck({
      territories: state.territories,
      K: state.K,
      maxDeviationPct: state.maxDeviationPct,
      allowRemote30Pct: state.allowRemote30Pct,
      splitCities: state.splitCities,
      hasLvl9Available: hasLvl9InRawData()
    });

    if (pre.fatal) {
      showToast(pre.reason, 4000);
      return;
    }

    state.isAlgoRunning = true;
    state.cancelAlgoRequested = false;

    const btnRun = document.getElementById('btnRunAlgorithm');
    const btnCancel = document.getElementById('btnCancelAlgorithm');
    const progWrap = document.getElementById('algoProgressWrap');
    const progBar = document.getElementById('algoProgressBar');
    const progStage = document.getElementById('algoStageText');
    const progPct = document.getElementById('algoPercentText');

    btnRun.style.display = 'none';
    btnCancel.style.display = 'inline-flex';
    progWrap.style.display = 'block';
    progBar.style.width = '2%';

    const starts = Number(document.getElementById('selectMultiStarts').value) || 5;
    const iterationsPerStart = starts >= 8 ? 3500 : starts >= 5 ? 2600 : 1800;

    try {
      const bestAudit = await SamaraGIS.RedistrictingEngine.runRedistricting({
        territories: state.territories,
        adj: state.adj,
        sharedBorderKm: state.sharedBorderKm,
        centroidDistKm: state.centroidDistKm,
        K: state.K,
        maxDeviationPct: state.maxDeviationPct,
        allowRemote30Pct: state.allowRemote30Pct,
        minPolsbyPopper: state.minPolsbyPopper,
        splitCities: state.splitCities,
        multiStarts: starts,
        iterationsPerStart,
        shouldCancel: () => state.cancelAlgoRequested,
        onLog: (lvl, msg) => appendAlgoLog(lvl, msg),
        onProgress: ({ percent, stage }) => {
          progBar.style.width = `${percent}%`;
          progPct.textContent = `${percent}%`;
          progStage.textContent = stage;
        }
      });

      if (bestAudit) {
        state.hasScheme = true;
        state.lastAudit = bestAudit;
        refreshPolygonStylesAndTooltips();
        renderMergedDistrictLayers(bestAudit);
        renderTerritoriesTable();
        renderBrushPalettes();
        renderAuditPanel(bestAudit);

        showToast(
          bestAudit.isFullyCompliant
            ? `Сформировано ${state.K} округов без правовых нарушений!`
            : `Нарезка завершена (проверьте заключение во вкладке «3. Правовой аудит»)`
        );
      }
    } catch (err) {
      appendAlgoLog('err', `Ошибка алгоритма: ${err.message}`);
      showToast(`Ошибка расчета: ${err.message}`, 4000);
    } finally {
      state.isAlgoRunning = false;
      btnRun.style.display = 'inline-flex';
      btnCancel.style.display = 'none';
    }
  }

  /**
   * Отображение / скрытие оверлея загрузки Overpass API.
   */
  function setLoadingOverlay(visible, options = {}) {
    const overlay = document.getElementById('mapLoadingOverlay');
    const spinner = document.getElementById('loadingSpinner');
    const titleEl = document.getElementById('loadingTitle');
    const msgEl = document.getElementById('loadingMessage');
    const errActions = document.getElementById('loadingErrorActions');

    overlay.classList.toggle('visible', Boolean(visible));
    if (!visible) return;

    spinner.style.display = options.isError ? 'none' : 'block';
    errActions.style.display = options.isError ? 'flex' : 'none';
    if (options.title) titleEl.textContent = options.title;
    if (options.message) msgEl.textContent = options.message;
  }

  function updateCacheMetaLabel() {
    const el = document.getElementById('osmCacheStatusText');
    if (!state.meta) {
      el.textContent = 'Границы не загружены';
      return;
    }
    const dt = state.meta.updatedAt
      ? new Date(state.meta.updatedAt).toLocaleString('ru-RU', {
          day: '2-digit',
          month: '2-digit',
          hour: '2-digit',
          minute: '2-digit'
        })
      : '';
    el.textContent = `Источник: ${state.meta.endpointName || state.meta.source} (${dt}, кеш localStorage)`;
  }

  /**
   * Живая загрузка из Overpass API с поддержкой переключения зеркал.
   */
  async function loadFromOverpass(preferredEndpointId) {
    setLoadingOverlay(true, {
      isError: false,
      title: 'Загрузка границ Самарской области из OpenStreetMap…',
      message: 'Подключение к публичному серверу Overpass API…'
    });

    try {
      const res = await SamaraGIS.OsmLoader.fetchSamaraFromOverpass({
        preferredEndpointId,
        onProgress: (info) => {
          setLoadingOverlay(true, {
            isError: false,
            title: 'Запрос границ OpenStreetMap (Overpass API)…',
            message: info.message
          });
        }
      });

      state.rawFeatureCollection = res.featureCollection;
      state.meta = res.meta;
      state.subdividedFeaturesOverride = null;
      updateCacheMetaLabel();
      setLoadingOverlay(false);

      rebuildActiveTerritories({ fitMap: true, autoFillDemoIfZero: true });
      showToast('Актуальные границы Самарской области загружены из OSM и сохранены в localStorage');
    } catch (err) {
      appendAlgoLog('err', err.message);
      setLoadingOverlay(true, {
        isError: true,
        title: 'Серверы Overpass API временно перегружены или недоступны',
        message: `${err.message}. Вы можете повторить попытку через резервное зеркало, загрузить встроенный эталонный снимок OSM Самарской области или выбрать файл GeoJSON с диска.`
      });
    }
  }

  /**
   * Изменение числа округов K и синхронизация чипов пресетов.
   */
  function setDistrictsK(newK) {
    const clamped = Math.max(2, Math.min(35, Math.round(Number(newK) || 5)));
    state.K = clamped;
    document.getElementById('inputDistrictsK').value = String(clamped);

    document.querySelectorAll('[data-k-preset]').forEach((chip) => {
      chip.classList.toggle('active', Number(chip.getAttribute('data-k-preset')) === clamped);
    });

    // Если при уменьшении K ранее был включен режим дробления на подсектора и он больше не нужен — сохраняем до явного сброса, либо обновляем метрики
    updateHeaderAndPreCheck();
    renderBrushPalettes();
    if (state.hasScheme) {
      recalculateAuditAndRedrawDistricts();
    }
  }

  /**
   * Массовый импорт численности избирателей из вставленного текста CSV / Excel.
   */
  function applyBulkCsvText(rawText) {
    const lines = String(rawText || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    const resBox = document.getElementById('csvImportResultBox');
    if (lines.length === 0) {
      resBox.style.display = 'block';
      resBox.className = 'alert-box alert-warn';
      resBox.textContent = 'Вставьте хотя бы одну строку вида «Название территории; Численность».';
      return;
    }

    let matched = 0;
    const unmatchedNames = [];

    for (const line of lines) {
      // Разбиваем по ';', табуляции из Excel или последней запятой перед числом
      let parts = line.split(/[;\t]/);
      if (parts.length < 2) {
        const m = line.match(/^(.+?)[,\s]+([\d\s\u00A0]+)$/);
        if (m) parts = [m[1], m[2]];
      }
      if (parts.length < 2) continue;

      const rawName = parts[0].trim();
      const digitsOnly = parts[1].replace(/[^\d]/g, '');
      if (!digitsOnly) continue; // Пропускаем строку заголовка («Территория; Численность»)

      const votersNum = parseInt(digitsOnly, 10);
      if (Number.isNaN(votersNum)) continue;

      const target = SamaraGIS.fuzzyMatchTerritory(rawName, state.territories);
      if (target) {
        target.voters = votersNum;
        matched++;
      } else {
        unmatchedNames.push(rawName);
      }
    }

    SamaraGIS.OsmLoader.saveVotersState(state.territories);
    renderTerritoriesTable();
    updateHeaderAndPreCheck();
    if (state.hasScheme) recalculateAuditAndRedrawDistricts();
    else refreshPolygonStylesAndTooltips();

    resBox.style.display = 'block';
    resBox.className = matched > 0 ? 'alert-box alert-ok' : 'alert-box alert-warn';
    resBox.innerHTML =
      `Сопоставлено и обновлено территорий: <strong>${matched}</strong> из ${lines.length}.` +
      (unmatchedNames.length > 0
        ? `<br/>Не найдены на текущей карте: ${escHtml(unmatchedNames.slice(0, 6).join(', '))}${unmatchedNames.length > 6 ? '…' : ''}`
        : '');

    if (matched > 0) {
      showToast(`Импортирована численность для ${matched} территорий`);
    }
  }

  /**
   * Привязка всех обработчиков событий интерфейса.
   */
  function bindEvents() {
    // Навигация по вкладкам
    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
    });

    document.getElementById('hdrLegalBadge').addEventListener('click', () => {
      switchTab('tab-audit');
    });

    // Сворачивание / разворачивание левой панели
    document.getElementById('btnToggleSidebar').addEventListener('click', () => {
      const ws = document.getElementById('workspace');
      const collapsed = ws.classList.toggle('sidebar-collapsed');
      document.getElementById('sidebarToggleIcon').textContent = collapsed ? '▶' : '◀';
      document.getElementById('sidebarToggleLabel').textContent = collapsed ? 'Открыть панель' : 'Панель';
      setTimeout(() => {
        if (map) map.invalidateSize();
      }, 280);
    });

    // Заполнение селектора зеркал Overpass API
    const epSelect = document.getElementById('overpassEndpointSelect');
    epSelect.innerHTML = SamaraGIS.OVERPASS_ENDPOINTS.map(
      (ep) => `<option value="${ep.id}">${escHtml(ep.name)}</option>`
    ).join('');

    // Кнопки работы с границами OSM и GeoJSON
    document.getElementById('btnRefreshOsm').addEventListener('click', () => {
      loadFromOverpass(epSelect.value);
    });

    document.getElementById('btnRetryMirror').addEventListener('click', () => {
      // Переключаемся на следующее зеркало в списке
      const idx = SamaraGIS.OVERPASS_ENDPOINTS.findIndex((e) => e.id === epSelect.value);
      const nextEp = SamaraGIS.OVERPASS_ENDPOINTS[(idx + 1) % SamaraGIS.OVERPASS_ENDPOINTS.length];
      epSelect.value = nextEp.id;
      loadFromOverpass(nextEp.id);
    });

    const activateOfflineBackup = () => {
      try {
        const res = SamaraGIS.OsmLoader.loadOfflineBackup();
        state.rawFeatureCollection = res.featureCollection;
        state.meta = res.meta;
        state.subdividedFeaturesOverride = null;
        updateCacheMetaLabel();
        setLoadingOverlay(false);
        rebuildActiveTerritories({ fitMap: true, autoFillDemoIfZero: true });
        showToast('Загружен встроенный снимок реальных границ OSM Самарской области');
      } catch (e) {
        showToast(e.message, 4000);
      }
    };

    document.getElementById('btnLoadOfflineSnapshot').addEventListener('click', activateOfflineBackup);
    document.getElementById('btnUseEmbeddedFallback').addEventListener('click', activateOfflineBackup);

    const fileGeoJsonInput = document.getElementById('fileInputGeoJson');
    document.getElementById('btnUploadGeoJson').addEventListener('click', () => fileGeoJsonInput.click());
    document.getElementById('btnOverlayUploadGeoJson').addEventListener('click', () => fileGeoJsonInput.click());

    fileGeoJsonInput.addEventListener('change', (ev) => {
      const file = ev.target.files && ev.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const res = SamaraGIS.OsmLoader.parseCustomGeoJsonText(String(reader.result), file.name);
          state.rawFeatureCollection = res.featureCollection;
          state.meta = res.meta;
          state.subdividedFeaturesOverride = null;
          updateCacheMetaLabel();
          setLoadingOverlay(false);
          rebuildActiveTerritories({ fitMap: true, autoFillDemoIfZero: false });
          showToast(`Загружен пользовательский файл ${file.name} (${state.territories.length} полигонов)`);
        } catch (err) {
          showToast(`Ошибка чтения GeoJSON: ${err.message}`, 4500);
        }
      };
      reader.readAsText(file, 'utf-8');
      fileGeoJsonInput.value = '';
    });

    document.getElementById('btnDownloadBaseGeoJson').addEventListener('click', () => {
      SamaraGIS.ExportService.exportBaseTerritoriesGeoJson(
        state.territories,
        state.rawFeatureCollection
      );
      showToast('Базовая карта GeoJSON сохранена');
    });

    // Переключатель деления крупных городов (Самара, Тольятти) на внутригородские районы (admin_level="9")
    document.getElementById('chkSplitCities').addEventListener('change', (ev) => {
      state.splitCities = Boolean(ev.target.checked);
      state.subdividedFeaturesOverride = null;
      rebuildActiveTerritories({ fitMap: false, autoFillDemoIfZero: true });
      showToast(
        state.splitCities
          ? 'Крупные города разделены на внутригородские районы (admin_level=9)'
          : 'Включен режим целых городских округов и районов (admin_level=6)'
      );
    });

    document.getElementById('btnRestoreOriginalPolygons').addEventListener('click', () => {
      state.subdividedFeaturesOverride = null;
      rebuildActiveTerritories({ fitMap: false, autoFillDemoIfZero: true });
      showToast('Восстановлены исходные границы административных районов');
    });

    // Кнопки управления численностью избирателей
    document.getElementById('btnFillDemoVoters').addEventListener('click', () => {
      fillDemoVotersData(false);
    });

    document.getElementById('btnClearVoters').addEventListener('click', () => {
      for (const t of state.territories) {
        t.voters = 0;
        t.isRemote = false;
      }
      SamaraGIS.OsmLoader.saveVotersState(state.territories);
      renderTerritoriesTable();
      updateHeaderAndPreCheck();
      if (state.hasScheme) recalculateAuditAndRedrawDistricts();
      else refreshPolygonStylesAndTooltips();
      showToast('Численность избирателей очищена');
    });

    document.getElementById('territorySearchInput').addEventListener('input', (ev) => {
      state.searchQuery = ev.target.value || '';
      renderTerritoriesTable();
    });

    // Модальное окно массового импорта CSV / Excel
    const csvModal = document.getElementById('csvImportModal');
    const closeCsvModal = () => csvModal.classList.remove('open');

    document.getElementById('btnOpenCsvModal').addEventListener('click', () => {
      document.getElementById('csvImportResultBox').style.display = 'none';
      csvModal.classList.add('open');
    });
    document.getElementById('btnCloseCsvModal').addEventListener('click', closeCsvModal);
    document.getElementById('btnCancelCsvModal').addEventListener('click', closeCsvModal);

    document.getElementById('btnInsertSampleCsv').addEventListener('click', () => {
      const sampleRows = state.territories.slice(0, 12).map((t) => {
        const demo = SamaraGIS.findDemoEntry({ osmId: t.osmId, name: t.name });
        return `${t.name}; ${demo ? demo.voters : t.voters || 35000}`;
      });
      document.getElementById('csvPasteTextarea').value = sampleRows.join('\n');
    });

    const fileInputCsv = document.getElementById('fileInputCsv');
    document.getElementById('btnPickCsvFile').addEventListener('click', () => fileInputCsv.click());
    fileInputCsv.addEventListener('change', (ev) => {
      const file = ev.target.files && ev.target.files[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        document.getElementById('csvPasteTextarea').value = String(reader.result || '');
        applyBulkCsvText(String(reader.result || ''));
      };
      reader.readAsText(file, 'utf-8');
      fileInputCsv.value = '';
    });

    document.getElementById('btnApplyCsvImport').addEventListener('click', () => {
      applyBulkCsvText(document.getElementById('csvPasteTextarea').value);
    });

    // Настройки алгоритма нарезки
    document.getElementById('inputDistrictsK').addEventListener('change', (ev) => {
      setDistrictsK(ev.target.value);
    });

    document.querySelectorAll('[data-k-preset]').forEach((chip) => {
      chip.addEventListener('click', () => {
        setDistrictsK(Number(chip.getAttribute('data-k-preset')));
      });
    });

    document.getElementById('inputMaxDevPct').addEventListener('input', (ev) => {
      state.maxDeviationPct = Number(ev.target.value) || 10;
      document.getElementById('lblMaxDevVal').textContent = String(state.maxDeviationPct);
      updateHeaderAndPreCheck();
      if (state.hasScheme) recalculateAuditAndRedrawDistricts();
    });

    document.getElementById('chkAllowRemote30').addEventListener('change', (ev) => {
      state.allowRemote30Pct = Boolean(ev.target.checked);
      updateHeaderAndPreCheck();
      if (state.hasScheme) recalculateAuditAndRedrawDistricts();
    });

    document.getElementById('inputMinPP').addEventListener('input', (ev) => {
      state.minPolsbyPopper = Number(ev.target.value) || 0.25;
      document.getElementById('lblMinPPVal').textContent = state.minPolsbyPopper.toFixed(2);
      if (state.hasScheme) recalculateAuditAndRedrawDistricts();
    });

    document.getElementById('btnRunAlgorithm').addEventListener('click', handleRunAlgorithm);
    document.getElementById('btnCancelAlgorithm').addEventListener('click', () => {
      state.cancelAlgoRequested = true;
    });

    // Ручная доводка комиссией (кисть)
    document.getElementById('chkManualBrushMode').addEventListener('change', (ev) => {
      setManualBrushMode(ev.target.checked);
    });
    document.getElementById('btnExitBrushFloating').addEventListener('click', () => {
      setManualBrushMode(false);
    });

    // Слои поверх карты
    document.getElementById('chkShowMergedBorders').addEventListener('change', () => {
      if (state.lastAudit) renderMergedDistrictLayers(state.lastAudit);
    });
    document.getElementById('chkShowCentroidBadges').addEventListener('change', () => {
      if (state.lastAudit) renderMergedDistrictLayers(state.lastAudit);
    });
    document.getElementById('btnFitRegionBounds').addEventListener('click', fitRegionOnMap);

    // Экспорт результата (GeoJSON, CSV с UTF-8 BOM, Печать / PDF)
    document.getElementById('btnExportDistrictsGeoJson').addEventListener('click', () => {
      try {
        SamaraGIS.ExportService.exportDistrictsGeoJson(state.lastAudit);
        showToast('Схема округов сохранена в формате GeoJSON');
      } catch (e) {
        showToast(e.message, 3500);
      }
    });

    document.getElementById('btnExportAuditCsv').addEventListener('click', () => {
      try {
        SamaraGIS.ExportService.exportAuditCsv(state.lastAudit);
        showToast('Ведомость распределения сохранена в CSV (UTF-8 BOM для Excel)');
      } catch (e) {
        showToast(e.message, 3500);
      }
    });

    document.getElementById('btnPrintOfficialReport').addEventListener('click', () => {
      try {
        SamaraGIS.ExportService.printOfficialReport(
          state.territories,
          state.lastAudit,
          document.getElementById('printReportContainer')
        );
      } catch (e) {
        showToast(e.message, 3500);
      }
    });
  }

  /**
   * Точка входа приложения при загрузке страницы.
   */
  async function bootstrap() {
    initMap();
    bindEvents();

    // 1. Проверяем кеш границ в localStorage
    const cachedFc = SamaraGIS.OsmLoader.getCachedGeoJson();
    if (cachedFc) {
      state.rawFeatureCollection = cachedFc;
      state.meta = SamaraGIS.OsmLoader.getCachedMeta() || {
        source: 'localStorage',
        endpointName: 'Локальный кеш браузера'
      };
      updateCacheMetaLabel();
      rebuildActiveTerritories({ fitMap: true, autoFillDemoIfZero: true });
      appendAlgoLog('ok', 'Административные границы восстановлены из localStorage.');
      return;
    }

    // 2. Первый запуск: обращаемся к публичному Overpass API (с перебором зеркал)
    await loadFromOverpass('mailru');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrap);
  } else {
    bootstrap();
  }
})(window);

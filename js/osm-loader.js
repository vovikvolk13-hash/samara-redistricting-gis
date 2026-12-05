/* ==========================================================================
   Модуль загрузки границ из OpenStreetMap (Overpass API + osmtogeojson),
   кеширования в localStorage и импорта/экспорта пользовательских GeoJSON
   ========================================================================== */

(function (global) {
  'use strict';

  const SamaraGIS = (global.SamaraGIS = global.SamaraGIS || {});

  const CACHE_KEY_GEOJSON = 'samara_gis_osm_geojson_v2';
  const CACHE_KEY_META = 'samara_gis_osm_meta_v2';
  const CACHE_KEY_VOTERS = 'samara_gis_voters_v2';

  /**
   * Формирует оптимизированный Overpass QL запрос для Самарской области (ISO3166-2 = RU-SAM):
   * загружает одновременно границы муниципальных районов / городских округов (admin_level=6)
   * и внутригородских районов Самары и Тольятти (admin_level=9), исключая сельские поселения
   * и соседние области.
   */
  function buildSamaraOverpassQuery() {
    return [
      '[out:json][timeout:55];',
      'rel["ISO3166-2"="RU-SAM"]["admin_level"="4"]->.sam;',
      'rel(r.sam:"subarea")["boundary"="administrative"]["admin_level"="6"]->.lvl6;',
      'rel(r.lvl6:"subarea")["boundary"="administrative"]["admin_level"="9"]->.lvl9;',
      '(.lvl6; .lvl9;)->.allrels;',
      '(.allrels; way(r.allrels); node(w););',
      'out body qt;'
    ].join('\n');
  }

  /**
   * Округление координат GeoJSON до 5 знаков (~1.1 м) для экономии памяти в localStorage.
   */
  function roundCoords(coords) {
    if (!Array.isArray(coords)) return coords;
    if (typeof coords[0] === 'number') {
      return [Math.round(coords[0] * 1e5) / 1e5, Math.round(coords[1] * 1e5) / 1e5];
    }
    return coords.map(roundCoords);
  }

  /**
   * Нормализует произвольный FeatureCollection (из osmtogeojson или загруженного файла GeoJSON).
   */
  function normalizeFeatureCollection(fc, isFromOsmToGeojson) {
    if (!fc || !Array.isArray(fc.features)) {
      throw new Error('Некорректный формат GeoJSON: отсутствует массив features.');
    }

    const validFeatures = [];
    let autoIdx = 1;

    for (const f of fc.features) {
      if (!f || !f.geometry) continue;
      const gType = f.geometry.type;
      if (gType !== 'Polygon' && gType !== 'MultiPolygon') continue;

      const props = Object.assign({}, f.properties || {});
      // osmtogeojson может помещать теги внутрь properties.tags или напрямую в properties
      const tags = props.tags && typeof props.tags === 'object' ? props.tags : props;

      const rawId = String(props.id || f.id || props.osmId || `custom/${autoIdx++}`);
      // При конвертации через osmtogeojson отсекаем служебные замкнутые линии (way/*), оставляя отношения границ (relation/*)
      if (isFromOsmToGeojson && rawId.startsWith('way/')) {
        continue;
      }

      const numOsmId = Number(String(props.osmId || rawId).replace(/\D+/g, '')) || 0;
      const adminLevel = String(
        tags.admin_level || props.admin_level || (SamaraGIS.SAMARA_CITY_DISTRICT_IDS.has(numOsmId) || SamaraGIS.TOLYATTI_CITY_DISTRICT_IDS.has(numOsmId) ? '9' : '6')
      );

      let name =
        tags['name:ru'] ||
        tags.name ||
        props.name ||
        props.NAME ||
        props.NAME_RU ||
        props.title ||
        `Территория #${autoIdx}`;

      validFeatures.push({
        type: 'Feature',
        properties: {
          id: rawId,
          osmId: numOsmId,
          name: String(name).trim(),
          admin_level: adminLevel,
          official_status: tags.official_status || props.official_status || '',
          voters: props.voters !== undefined ? Number(props.voters) : undefined,
          isRemote: Boolean(props.isRemote)
        },
        geometry: {
          type: gType,
          coordinates: roundCoords(f.geometry.coordinates)
        }
      });
    }

    if (validFeatures.length === 0) {
      throw new Error('В полученных данных не найдено полигональных границ территорий.');
    }

    return {
      type: 'FeatureCollection',
      features: validFeatures
    };
  }

  /**
   * Запрос к одному серверу Overpass API с таймаутом AbortController.
   */
  async function fetchFromSingleEndpoint(endpoint, query, timeoutMs = 28000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const body = 'data=' + encodeURIComponent(query);
      const response = await fetch(endpoint.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
          'Accept': 'application/json'
        },
        body,
        signal: controller.signal
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} (${endpoint.name})`);
      }
      const osmJson = await response.json();
      if (!osmJson || !Array.isArray(osmJson.elements) || osmJson.elements.length === 0) {
        throw new Error(`Пустой ответ Overpass API (${endpoint.name})`);
      }
      if (typeof global.osmtogeojson !== 'function') {
        throw new Error('Библиотека osmtogeojson не загружена.');
      }
      const rawGeoJson = global.osmtogeojson(osmJson);
      return normalizeFeatureCollection(rawGeoJson, true);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Загрузка границ Самарской области из Overpass API с автоматическим перебором резервных зеркал.
   */
  async function fetchSamaraFromOverpass(options = {}) {
    const { preferredEndpointId = null, onProgress = null } = options;
    const endpoints = SamaraGIS.OVERPASS_ENDPOINTS.slice();

    if (preferredEndpointId) {
      endpoints.sort((a, b) => (a.id === preferredEndpointId ? -1 : b.id === preferredEndpointId ? 1 : 0));
    }

    const query = buildSamaraOverpassQuery();
    const errors = [];

    for (let i = 0; i < endpoints.length; i++) {
      const ep = endpoints[i];
      if (onProgress) {
        onProgress({
          step: i + 1,
          total: endpoints.length,
          endpoint: ep,
          message: `Запрос границ Самарской области через ${ep.name} (попытка ${i + 1} из ${endpoints.length})…`
        });
      }
      try {
        const fc = await fetchFromSingleEndpoint(ep, query, 26000);
        saveGeoJsonCache(fc, {
          source: 'overpass',
          endpointId: ep.id,
          endpointName: ep.name,
          updatedAt: new Date().toISOString()
        });
        return {
          featureCollection: fc,
          meta: getCachedMeta()
        };
      } catch (err) {
        const reason = err.name === 'AbortError' ? `Таймаут ожидания (${ep.name})` : err.message;
        errors.push(reason);
      }
    }

    const finalErr = new Error(
      'Не удалось получить ответ от серверов Overpass API: ' + errors.join('; ')
    );
    finalErr.details = errors;
    throw finalErr;
  }

  /**
   * Сохранение и чтение кеша границ в localStorage (с защитой от переполнения квоты).
   */
  function saveGeoJsonCache(fc, meta) {
    try {
      global.localStorage.setItem(CACHE_KEY_GEOJSON, JSON.stringify(fc));
      global.localStorage.setItem(CACHE_KEY_META, JSON.stringify(meta));
      return true;
    } catch (e) {
      // Если превышен лимит localStorage (~5 МБ), слегка упрощаем геометрию через turf.simplify
      try {
        if (global.turf && typeof global.turf.simplify === 'function') {
          const simplified = {
            type: 'FeatureCollection',
            features: fc.features.map((f) =>
              global.turf.simplify(f, { tolerance: 0.0003, highQuality: false, mutate: false })
            )
          };
          global.localStorage.setItem(CACHE_KEY_GEOJSON, JSON.stringify(simplified));
          global.localStorage.setItem(
            CACHE_KEY_META,
            JSON.stringify(Object.assign({}, meta, { simplifiedForStorage: true }))
          );
          return true;
        }
      } catch (_) {
        // Игнорируем ошибку записи кеша, продолжая работу в оперативной памяти
      }
      return false;
    }
  }

  function getCachedGeoJson() {
    try {
      const raw = global.localStorage.getItem(CACHE_KEY_GEOJSON);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.features) && parsed.features.length > 0) {
        return parsed;
      }
    } catch (_) {
      return null;
    }
    return null;
  }

  function getCachedMeta() {
    try {
      const raw = global.localStorage.getItem(CACHE_KEY_META);
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  /**
   * Сохранение и восстановление введенной численности избирателей и флагов труднодоступности
   * с автоматической синхронизацией сумм между г.о. Самара / Тольятти (admin_level=6)
   * и их внутригородскими районами (admin_level=9).
   */
  function saveVotersState(territories) {
    try {
      const prevRaw = global.localStorage.getItem(CACHE_KEY_VOTERS);
      const merged = prevRaw ? JSON.parse(prevRaw) : {};

      let samaraLvl9Sum = 0;
      let samaraLvl9Count = 0;
      let tolyattiLvl9Sum = 0;
      let tolyattiLvl9Count = 0;

      for (const t of territories) {
        const v = Number(t.voters) || 0;
        merged[t.key] = {
          voters: v,
          isRemote: Boolean(t.isRemote)
        };
        const osmId = Number(t.osmId) || 0;
        if (SamaraGIS.SAMARA_CITY_DISTRICT_IDS.has(osmId)) {
          samaraLvl9Sum += v;
          samaraLvl9Count++;
        } else if (SamaraGIS.TOLYATTI_CITY_DISTRICT_IDS.has(osmId)) {
          tolyattiLvl9Sum += v;
          tolyattiLvl9Count++;
        }
      }

      // Синхронизируем численность целого городского округа с суммой его внутригородских районов
      if (samaraLvl9Count > 0) {
        merged['relation/287507'] = {
          voters: samaraLvl9Sum,
          isRemote: Boolean(merged['relation/287507'] && merged['relation/287507'].isRemote)
        };
      }
      if (tolyattiLvl9Count > 0) {
        merged['relation/1345135'] = {
          voters: tolyattiLvl9Sum,
          isRemote: Boolean(merged['relation/1345135'] && merged['relation/1345135'].isRemote)
        };
      }

      global.localStorage.setItem(CACHE_KEY_VOTERS, JSON.stringify(merged));
    } catch (_) {
      // ignore quota error
    }
  }

  function loadVotersState() {
    try {
      const raw = global.localStorage.getItem(CACHE_KEY_VOTERS);
      const map = raw ? JSON.parse(raw) : {};

      // Если в кеше есть внутригородские районы Самары / Тольятти, но еще нет суммарной записи города (admin_level=6)
      if (!map['relation/287507'] || !map['relation/287507'].voters) {
        let s = 0;
        for (const id of SamaraGIS.SAMARA_CITY_DISTRICT_IDS) {
          if (map[`relation/${id}`]) s += Number(map[`relation/${id}`].voters) || 0;
        }
        if (s > 0) map['relation/287507'] = { voters: s, isRemote: false };
      }
      if (!map['relation/1345135'] || !map['relation/1345135'].voters) {
        let s = 0;
        for (const id of SamaraGIS.TOLYATTI_CITY_DISTRICT_IDS) {
          if (map[`relation/${id}`]) s += Number(map[`relation/${id}`].voters) || 0;
        }
        if (s > 0) map['relation/1345135'] = { voters: s, isRemote: false };
      }

      return map;
    } catch (_) {
      return {};
    }
  }

  /**
   * Формирует рабочий набор полигонов с учетом переключателя:
   * - splitCities = false: только уровень муниципальных районов и городских округов (admin_level="6")
   * - splitCities = true: заменяет крупные городские округа (Самара, Тольятти или любые города,
   *   имеющие внутригородские районы admin_level="9") на их внутригородские районы.
   */
  function selectActiveFeatures(rawFc, splitCities) {
    const all = rawFc.features || [];
    const lvl6 = all.filter((f) => String(f.properties.admin_level || '6') === '6');
    const lvl9 = all.filter((f) => String(f.properties.admin_level) === '9');

    // Если в пользовательском GeoJSON вообще нет разделения по уровням — возвращаем все полигоны как есть
    if (lvl6.length === 0) {
      return all.map((f) => JSON.parse(JSON.stringify(f)));
    }

    if (!splitCities || lvl9.length === 0) {
      return lvl6.map((f) => JSON.parse(JSON.stringify(f)));
    }

    // Определяем, к каким городским округам относятся районы admin_level=9
    const replacedParentIds = new Set();
    const enrichedLvl9 = lvl9.map((f) => {
      const clone = JSON.parse(JSON.stringify(f));
      const osmId = Number(clone.properties.osmId) || 0;
      let parentCityLabel = null;

      if (SamaraGIS.SAMARA_CITY_DISTRICT_IDS.has(osmId)) {
        parentCityLabel = 'г. Самара';
        replacedParentIds.add(287507);
      } else if (SamaraGIS.TOLYATTI_CITY_DISTRICT_IDS.has(osmId)) {
        parentCityLabel = 'г. Тольятти';
        replacedParentIds.add(1345135);
      } else if (global.turf) {
        // Универсальная пространственная привязка для любого региона РФ
        try {
          const pt = global.turf.pointOnFeature(clone);
          for (const parent of lvl6) {
            if (global.turf.booleanPointInPolygon(pt, parent)) {
              const pId = parent.properties.osmId || parent.properties.id;
              replacedParentIds.add(pId);
              const cleanParent = String(parent.properties.name || '')
                .replace(/городской округ/gi, '')
                .trim();
              if (cleanParent) parentCityLabel = 'г. ' + cleanParent;
              break;
            }
          }
        } catch (_) {
          // ignore geometry check error
        }
      }

      if (parentCityLabel && !clone.properties.name.toLowerCase().includes(parentCityLabel.toLowerCase().replace('г. ', ''))) {
        clone.properties.rawName = clone.properties.name;
        clone.properties.name = `${parentCityLabel} — ${clone.properties.name}`;
      }
      return clone;
    });

    // Также проверяем по названиям Самары и Тольятти, если ID отличаются
    const filteredLvl6 = lvl6.filter((f) => {
      const osmId = Number(f.properties.osmId) || f.properties.id;
      if (replacedParentIds.has(osmId)) return false;
      const low = String(f.properties.name || '').toLowerCase();
      if (
        enrichedLvl9.length > 0 &&
        (low === 'городской округ самара' || low === 'городской округ тольятти')
      ) {
        return false;
      }
      return true;
    });

    return [...filteredLvl6.map((f) => JSON.parse(JSON.stringify(f))), ...enrichedLvl9];
  }

  /**
   * Загрузка встроенного автономного снимка OSM Самарской области.
   */
  function loadOfflineBackup() {
    if (!SamaraGIS.OFFLINE_SAMARA_GEOJSON) {
      throw new Error('Встроенный снимок границ Самарской области не найден.');
    }
    const fc = normalizeFeatureCollection(SamaraGIS.OFFLINE_SAMARA_GEOJSON, false);
    const meta = {
      source: 'offline_osm_snapshot',
      endpointName: 'Автономный снимок OSM (RU-SAM)',
      updatedAt: new Date().toISOString()
    };
    saveGeoJsonCache(fc, meta);
    return { featureCollection: fc, meta };
  }

  /**
   * Разбор загруженного с диска файла GeoJSON.
   */
  function parseCustomGeoJsonText(text, fileName) {
    const raw = JSON.parse(text);
    const fc = normalizeFeatureCollection(raw, false);
    const meta = {
      source: 'custom_file',
      endpointName: `Файл: ${fileName || 'custom.geojson'}`,
      updatedAt: new Date().toISOString()
    };
    saveGeoJsonCache(fc, meta);
    return { featureCollection: fc, meta };
  }

  SamaraGIS.OsmLoader = {
    fetchSamaraFromOverpass,
    getCachedGeoJson,
    getCachedMeta,
    loadOfflineBackup,
    parseCustomGeoJsonText,
    selectActiveFeatures,
    saveVotersState,
    loadVotersState
  };
})(window);

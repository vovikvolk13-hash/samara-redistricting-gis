/* ==========================================================================
   Модуль конфигурации, справочных данных ЦИК / ИКСО и нечеткого поиска
   Самарская область (ISO3166-2: RU-SAM), ст. 18 ФЗ № 67-ФЗ
   ========================================================================== */

(function (global) {
  'use strict';

  const SamaraGIS = (global.SamaraGIS = global.SamaraGIS || {});

  /**
   * Список публичных серверов Overpass API с поддержкой переключения (failover).
   */
  SamaraGIS.OVERPASS_ENDPOINTS = [
    {
      id: 'mailru',
      name: 'VK Maps / Mail.ru (быстрое зеркало РФ)',
      url: 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'
    },
    {
      id: 'de',
      name: 'overpass-api.de (основной международный)',
      url: 'https://overpass-api.de/api/interpreter'
    },
    {
      id: 'kumi',
      name: 'overpass.kumi.systems (резервное зеркало)',
      url: 'https://overpass.kumi.systems/api/interpreter'
    },
    {
      id: 'coffee',
      name: 'overpass.private.coffee (резервное зеркало 2)',
      url: 'https://overpass.private.coffee/api/interpreter'
    }
  ];

  /**
   * Контрастная картографическая палитра для одномандатных округов (до 35 округов).
   */
  SamaraGIS.DISTRICT_COLORS = [
    '#2563eb', '#16a34a', '#ea580c', '#9333ea', '#0891b2',
    '#dc2626', '#ca8a04', '#4f46e5', '#0d9488', '#db2777',
    '#65a30d', '#d97706', '#7c3aed', '#0284c7', '#be123c',
    '#15803d', '#b45309', '#4338ca', '#0f766e', '#a21caf',
    '#3b82f6', '#22c55e', '#f97316', '#a855f7', '#06b6d4',
    '#ef4444', '#eab308', '#6366f1', '#14b8a6', '#ec4899',
    '#84cc16', '#f59e0b', '#8b5cf6', '#38bdf8', '#f43f5e'
  ];

  /**
   * Эталонный демо-набор ориентировочной численности избирателей Самарской области
   * (согласовано по сумме внутригородских районов г.о. Самара и г.о. Тольятти).
   */
  SamaraGIS.SAMARA_DEMO_VOTERS = [
    // --- Городские округа (admin_level = 6) ---
    { osmId: 287507, name: 'городской округ Самара', level: '6', voters: 916500, aliases: ['самара', 'г самара', 'го самара'] },
    { osmId: 1345135, name: 'городской округ Тольятти', level: '6', voters: 524200, aliases: ['тольятти', 'г тольятти', 'го тольятти'] },
    { osmId: 1345143, name: 'городской округ Сызрань', level: '6', voters: 131400, aliases: ['сызрань', 'г сызрань', 'го сызрань'] },
    { osmId: 1263373, name: 'городской округ Новокуйбышевск', level: '6', voters: 79600, aliases: ['новокуйбышевск', 'г новокуйбышевск'] },
    { osmId: 1345136, name: 'городской округ Чапаевск', level: '6', voters: 55800, aliases: ['чапаевск', 'г чапаевск'] },
    { osmId: 1345138, name: 'городской округ Жигулёвск', level: '6', voters: 44900, aliases: ['жигулевск', 'жигулёвск', 'г жигулевск'] },
    { osmId: 1345144, name: 'городской округ Кинель', level: '6', voters: 44200, aliases: ['кинель', 'г кинель', 'го кинель'] },
    { osmId: 1345145, name: 'городской округ Отрадный', level: '6', voters: 37600, aliases: ['отрадный', 'г отрадный'] },
    { osmId: 1345142, name: 'городской округ Похвистнево', level: '6', voters: 21900, aliases: ['похвистнево', 'г похвистнево', 'го похвистнево'] },
    { osmId: 1345146, name: 'городской округ Октябрьск', level: '6', voters: 20400, aliases: ['октябрьск', 'г октябрьск', 'го октябрьск'] },

    // --- Внутригородские районы г.о. Самара (admin_level = 9, сумма = 916 500) ---
    { osmId: 285136, name: 'г. Самара — Промышленный район', rawName: 'Промышленный район', city: 'Самара', level: '9', voters: 207400, aliases: ['промышленный', 'самара промышленный'] },
    { osmId: 285953, name: 'г. Самара — Кировский район', rawName: 'Кировский район', city: 'Самара', level: '9', voters: 176800, aliases: ['кировский', 'самара кировский'] },
    { osmId: 284582, name: 'г. Самара — Советский район', rawName: 'Советский район', city: 'Самара', level: '9', voters: 136200, aliases: ['советский', 'самара советский'] },
    { osmId: 284542, name: 'г. Самара — Октябрьский район', rawName: 'Октябрьский район', city: 'Самара', level: '9', voters: 101500, aliases: ['октябрьский', 'самара октябрьский'] },
    { osmId: 285954, name: 'г. Самара — Красноглинский район', rawName: 'Красноглинский район', city: 'Самара', level: '9', voters: 72600, aliases: ['красноглинский', 'самара красноглинский'] },
    { osmId: 283645, name: 'г. Самара — Железнодорожный район', rawName: 'Железнодорожный район', city: 'Самара', level: '9', voters: 70900, aliases: ['железнодорожный', 'самара железнодорожный'] },
    { osmId: 283540, name: 'г. Самара — Куйбышевский район', rawName: 'Куйбышевский район', city: 'Самара', level: '9', voters: 68400, aliases: ['куйбышевский', 'самара куйбышевский'] },
    { osmId: 283781, name: 'г. Самара — Ленинский район', rawName: 'Ленинский район', city: 'Самара', level: '9', voters: 54100, aliases: ['ленинский', 'самара ленинский'] },
    { osmId: 283541, name: 'г. Самара — Самарский район', rawName: 'Самарский район', city: 'Самара', level: '9', voters: 28600, aliases: ['самарский', 'самара самарский'] },

    // --- Внутригородские районы г.о. Тольятти (admin_level = 9, сумма = 524 200) ---
    { osmId: 2448019, name: 'г. Тольятти — Автозаводский район', rawName: 'Автозаводский район', city: 'Тольятти', level: '9', voters: 311800, aliases: ['автозаводский', 'тольятти автозаводский'] },
    { osmId: 2448021, name: 'г. Тольятти — Центральный район', rawName: 'Центральный район', city: 'Тольятти', level: '9', voters: 121900, aliases: ['центральный', 'тольятти центральный'] },
    { osmId: 2448020, name: 'г. Тольятти — Комсомольский район', rawName: 'Комсомольский район', city: 'Тольятти', level: '9', voters: 90500, aliases: ['комсомольский', 'тольятти комсомольский'] },

    // --- Муниципальные районы Самарской области (admin_level = 6, 27 районов) ---
    { osmId: 1340132, name: 'Волжский район', level: '6', voters: 86500, aliases: ['волжский'] },
    { osmId: 1340540, name: 'Ставропольский район', level: '6', voters: 64800, aliases: ['ставропольский'] },
    { osmId: 1270388, name: 'Красноярский район', level: '6', voters: 47200, aliases: ['красноярский'] },
    { osmId: 309111, name: 'Кинель-Черкасский район', level: '6', voters: 35400, aliases: ['кинель-черкасский', 'кинель черкасский'] },
    { osmId: 1338531, name: 'Сергиевский район', level: '6', voters: 34600, aliases: ['сергиевский'] },
    { osmId: 1345137, name: 'Безенчукский район', level: '6', voters: 30800, aliases: ['безенчукский'] },
    { osmId: 1338383, name: 'Кинельский район', level: '6', voters: 26900, aliases: ['кинельский'] },
    { osmId: 1337717, name: 'Нефтегорский район', level: '6', voters: 24300, aliases: ['нефтегорский'] },
    { osmId: 1332843, name: 'Похвистневский район', level: '6', voters: 21700, aliases: ['похвистневский'] },
    { osmId: 1340153, name: 'Сызранский район', level: '6', voters: 19200, aliases: ['сызранский'] },
    { osmId: 1337718, name: 'Борский район', level: '6', voters: 18900, aliases: ['борский'] },
    { osmId: 1245501, name: 'Приволжский район', level: '6', voters: 18400, aliases: ['приволжский'] },
    { osmId: 1338521, name: 'Кошкинский район', level: '6', voters: 17300, aliases: ['кошкинский'] },
    { osmId: 1340154, name: 'Шигонский район', level: '6', voters: 15600, aliases: ['шигонский'] },
    { osmId: 1338382, name: 'Большеглушицкий район', level: '6', voters: 14800, aliases: ['большеглушицкий'] },
    { osmId: 1338342, name: 'Большечерниговский район', level: '6', voters: 13900, aliases: ['большечерниговский'] },
    { osmId: 1253410, name: 'Красноармейский район', level: '6', voters: 13700, aliases: ['красноармейский'] },
    { osmId: 1338341, name: 'Пестравский район', level: '6', voters: 13100, aliases: ['пестравский'] },
    { osmId: 1252015, name: 'Хворостянский район', level: '6', voters: 12400, aliases: ['хворостянский'] },
    { osmId: 1338520, name: 'Шенталинский район', level: '6', voters: 11900, aliases: ['шенталинский'] },
    { osmId: 1338384, name: 'Богатовский район', level: '6', voters: 11800, aliases: ['богатовский'] },
    { osmId: 1337712, name: 'Клявлинский район', level: '6', voters: 11600, aliases: ['клявлинский'] },
    { osmId: 1338522, name: 'Челно-Вершинский район', level: '6', voters: 11500, aliases: ['челно-вершинский', 'челно вершинский'] },
    { osmId: 1338392, name: 'Исаклинский район', level: '6', voters: 10400, aliases: ['исаклинский'] },
    { osmId: 1244855, name: 'Алексеевский район', level: '6', voters: 9100, aliases: ['алексеевский'] },
    { osmId: 1337713, name: 'Камышлинский район', level: '6', voters: 8500, aliases: ['камышлинский'] },
    { osmId: 1340131, name: 'Елховский район', level: '6', voters: 7800, aliases: ['елховский'] }
  ];

  // Известные ID внутригородских районов в OSM для точной привязки к городу
  SamaraGIS.SAMARA_CITY_DISTRICT_IDS = new Set([
    283540, 283541, 283645, 283781, 284542, 284582, 285136, 285953, 285954
  ]);
  SamaraGIS.TOLYATTI_CITY_DISTRICT_IDS = new Set([
    2448019, 2448020, 2448021
  ]);
  SamaraGIS.LARGE_CITY_OSM_IDS = new Set([287507, 1345135]);

  /**
   * Очищает название территории от статусных слов («муниципальный район», «городской округ», «г.о.» и т.д.)
   * для нечеткого сопоставления при импорте CSV/Excel.
   */
  SamaraGIS.normalizeTerritoryName = function (raw, stripCityPrefix) {
    if (!raw) return '';
    let s = String(raw)
      .toLowerCase()
      .replace(/ё/g, 'е')
      .replace(/[«»"'().,—–\-]/g, ' ');

    if (stripCityPrefix) {
      s = s.replace(/\b(г|город)\s+(самара|тольятти)\b/g, ' ');
    }

    const stopWords = [
      'муниципальный',
      'внутригородской',
      'городской',
      'округ',
      'район',
      'самарской',
      'области',
      'область',
      'го',
      'мр',
      'р н',
      'г о',
      'вн',
      'город',
      'г'
    ];

    const regex = new RegExp('(^|\\s)(' + stopWords.join('|') + ')(?=\\s|$)', 'g');
    s = s.replace(regex, ' ').replace(/\s+/g, ' ').trim();
    return s;
  };

  /**
   * Расстояние Левенштейна для устойчивости к мелким опечаткам при импорте.
   */
  SamaraGIS.levenshtein = function (a, b) {
    if (a === b) return 0;
    if (!a.length) return b.length;
    if (!b.length) return a.length;
    const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    const curr = new Array(b.length + 1);
    for (let i = 1; i <= a.length; i++) {
      curr[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const cost = a[i - 1] === b[j - 1] ? 0 : 1;
        curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
      }
      for (let j = 0; j <= b.length; j++) prev[j] = curr[j];
    }
    return prev[b.length];
  };

  /**
   * Подбирает эталонную запись демо-данных для произвольного объекта территории из OSM/GeoJSON.
   */
  SamaraGIS.findDemoEntry = function (featureProps) {
    const numId = Number(String(featureProps.osmId || featureProps.id || '').replace(/\D+/g, ''));
    if (numId) {
      const byId = SamaraGIS.SAMARA_DEMO_VOTERS.find((d) => d.osmId === numId);
      if (byId) return byId;
    }
    const normFull = SamaraGIS.normalizeTerritoryName(featureProps.name, false);
    const normShort = SamaraGIS.normalizeTerritoryName(featureProps.name, true);
    for (const item of SamaraGIS.SAMARA_DEMO_VOTERS) {
      const itemFull = SamaraGIS.normalizeTerritoryName(item.name, false);
      const itemShort = SamaraGIS.normalizeTerritoryName(item.rawName || item.name, true);
      if (normFull === itemFull || (normShort && normShort === itemShort)) {
        return item;
      }
      if (item.aliases && item.aliases.some((al) => SamaraGIS.normalizeTerritoryName(al, false) === normFull)) {
        return item;
      }
    }
    return null;
  };

  /**
   * Нечеткое сопоставление названия из пользовательской таблицы CSV/Excel со списком текущих территорий карты.
   */
  SamaraGIS.fuzzyMatchTerritory = function (inputName, territories) {
    const qFull = SamaraGIS.normalizeTerritoryName(inputName, false);
    const qShort = SamaraGIS.normalizeTerritoryName(inputName, true);
    if (!qFull && !qShort) return null;

    // 1. Точное совпадение нормализованной строки (с учетом города)
    for (const t of territories) {
      const tFull = SamaraGIS.normalizeTerritoryName(t.name, false);
      if (tFull === qFull) return t;
    }

    // 2. Точное совпадение короткого названия (например, «Промышленный район» -> «г. Самара — Промышленный район»)
    for (const t of territories) {
      const tShort = SamaraGIS.normalizeTerritoryName(t.name, true);
      if (tShort && (tShort === qShort || tShort === qFull)) return t;
    }

    // 3. Вхождение подстроки или минимальная дистанция Левенштейна (<= 2 символов)
    let best = null;
    let bestDist = Infinity;
    for (const t of territories) {
      const tShort = SamaraGIS.normalizeTerritoryName(t.name, true);
      const tFull = SamaraGIS.normalizeTerritoryName(t.name, false);
      if (qShort.length >= 4 && (tShort.includes(qShort) || qShort.includes(tShort))) {
        const diff = Math.abs(tShort.length - qShort.length);
        if (diff < bestDist) {
          bestDist = diff;
          best = t;
        }
      }
      const d = Math.min(
        SamaraGIS.levenshtein(qFull, tFull),
        qShort ? SamaraGIS.levenshtein(qShort, tShort) : 99
      );
      if (d <= 2 && d < bestDist) {
        bestDist = d;
        best = t;
      }
    }
    return best;
  };

  /**
   * Форматирование чисел по русскому стандарту (разделитель разрядов — неразрывный пробел).
   */
  SamaraGIS.fmtInt = function (n) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
    return Math.round(Number(n)).toLocaleString('ru-RU');
  };

  SamaraGIS.fmtDec = function (n, digits = 2) {
    if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
    return Number(n).toLocaleString('ru-RU', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits
    });
  };
})(window);

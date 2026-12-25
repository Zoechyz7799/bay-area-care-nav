/**
 * engine.js — 阻力、步驟卡、意圖解析、250ms 佇列與 localStorage 快取
 */
(function (global) {
  "use strict";

  const CACHE_PREFIX = "baycare.amap.v3.";
  const PLACE_SEARCH_CAP = 600;
  const GAP_MS = 250;
  let chain = Promise.resolve();
  let lastCallAt = 0;

  const SZ_LINE_COLORS = {
    1: "#00A650",
    2: "#D97A2B",
    3: "#009BD9",
    4: "#E2231A",
    5: "#8E4396",
    7: "#003B90",
    8: "#D97A2B",
    9: "#8F563B",
    10: "#F06EAA",
    11: "#6A1D4D",
    13: "#DE7C00",
  };

  function clamp(n, min, max) {
    return Math.min(max, Math.max(min, n));
  }
  function round1(n) {
    return Math.round(n * 10) / 10;
  }
  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  function haversineMeters(a, b) {
    if (!a || !b) return 0;
    const toRad = (d) => (d * Math.PI) / 180;
    const dLat = toRad(b[1] - a[1]);
    const dLng = toRad(b[0] - a[0]);
    const lat1 = toRad(a[1]);
    const lat2 = toRad(b[1]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
    return 2 * 6371000 * Math.asin(Math.min(1, Math.sqrt(h)));
  }
  function lngLatOf(p) {
    if (!p) return null;
    if (Array.isArray(p) && p.length >= 2) return [Number(p[0]), Number(p[1])];
    if (typeof p.lng === "number" && typeof p.lat === "number") return [p.lng, p.lat];
    if (typeof p.getLng === "function") return [p.getLng(), p.getLat()];
    if (p.location) return lngLatOf(p.location);
    return null;
  }
  function cacheGet(key) {
    try {
      const raw = global.localStorage && global.localStorage.getItem(CACHE_PREFIX + key);
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }
  function cacheSet(key, value) {
    try {
      if (global.localStorage) global.localStorage.setItem(CACHE_PREFIX + key, JSON.stringify(value));
    } catch (e) {}
  }
  function shouldCache(result) {
    return !!(result && (result.status === "complete" || result.status === "no_data"));
  }
  function enqueueAmap(cacheKey, runner) {
    const cached = cacheGet(cacheKey);
    if (cached) return Promise.resolve(Object.assign({}, cached, { fromCache: true }));
    const job = chain.then(async () => {
      const again = cacheGet(cacheKey);
      if (again) return Object.assign({}, again, { fromCache: true });
      const wait = Math.max(0, GAP_MS - (Date.now() - lastCallAt));
      if (wait) await sleep(wait);
      lastCallAt = Date.now();
      const result = await runner();
      if (shouldCache(result)) {
        const stored = Object.assign({}, result);
        delete stored.fromCache;
        cacheSet(cacheKey, stored);
      }
      return Object.assign({}, result, { fromCache: false });
    });
    chain = job.catch(() => {});
    return job;
  }

  function weatherIsTough(live, simulate) {
    if (simulate) return true;
    if (!live) return false;
    const weather = String(live.weather || "");
    const temp = Number(live.temperature);
    if (/雨|雷|雪|rain|thunder|storm/i.test(weather)) return true;
    if (!isNaN(temp) && temp >= 33) return true;
    return false;
  }

  function computeSpatialResistance(input) {
    const walkMeters = Number(input.walkMeters) || 0;
    const transferCount = Number(input.transferCount) || 0;
    const totalMinutes = Number(input.totalMinutes) || 0;
    const hubComplexity = Number(input.hubComplexity) || 0;
    const bufferCount = Number(input.bufferCount) || 0;
    let S_walk = Math.min(100, (walkMeters / 3000) * 100);
    if (input.toughWeather) S_walk = Math.min(100, S_walk * 1.35);
    const S_transfer = Math.min(100, transferCount * 35);
    const S_time = Math.min(100, (totalMinutes / 90) * 100);
    const S_hub = hubComplexity;
    const B_buffer = Math.min(15, bufferCount * 3);
    const wWalk = input.returnMode ? 0.4 : 0.3;
    const wTransfer = input.returnMode ? 0.35 : 0.3;
    const wTime = input.returnMode ? 0.15 : 0.2;
    const wHub = input.returnMode ? 0.1 : 0.2;
    let raw = wWalk * S_walk + wTransfer * S_transfer + wTime * S_time + wHub * S_hub - B_buffer;
    if (input.toughWeather && input.outdoorPort) raw += 4;
    if (input.hasBus) raw += 20;
    if (totalMinutes > 90) raw += Math.min(32, (totalMinutes - 90) / 8);
    const total = Math.round(clamp(raw, 0, 100));
    let band = "low";
    if (total > 60) band = "high";
    else if (total >= 41) band = "medium";
    return {
      walkLoad: round1(S_walk),
      transferLoad: round1(S_transfer),
      timeLoad: round1(S_time),
      hubLoad: round1(S_hub),
      bufferCut: round1(B_buffer),
      total,
      band,
      walkMeters,
      transferCount,
      totalMinutes,
      bufferCount,
    };
  }

  function computeSandboxScores(zones, weights, scanByZone) {
    const w = {
      lowResistance: Number(weights.lowResistance) || 0,
      serviceGap: Number(weights.serviceGap) || 0,
      divertBonus: Number(weights.divertBonus) || 0,
      rentEfficiency: Number(weights.rentEfficiency) || 0,
    };
    const sum = w.lowResistance + w.serviceGap + w.divertBonus + w.rentEfficiency;
    const nw =
      sum <= 0
        ? { lowResistance: 0.25, serviceGap: 0.25, divertBonus: 0.25, rentEfficiency: 0.25 }
        : {
            lowResistance: w.lowResistance / sum,
            serviceGap: w.serviceGap / sum,
            divertBonus: w.divertBonus / sum,
            rentEfficiency: w.rentEfficiency / sum,
          };
    const ranked = (zones || []).map((z) => {
      let gap = z.serviceGap;
      const scan = scanByZone && scanByZone[z.id];
      if (scan) {
        const local = (Number(scan.hospital) || 0) + (Number(scan.tcm) || 0) + (Number(scan.dental) || 0);
        const scannedGap = clamp(100 - local / 4, 15, 95);
        gap = Math.round(z.serviceGap * 0.55 + scannedGap * 0.45);
      }
      const score =
        nw.lowResistance * z.lowResistance + nw.serviceGap * gap + nw.divertBonus * z.divertBonus + nw.rentEfficiency * z.rentEfficiency;
      return Object.assign({}, z, { score: Math.round(score * 10) / 10, serviceGapUsed: gap });
    });
    ranked.sort((a, b) => b.score - a.score);
    ranked.forEach((z, i) => {
      z.rank = i + 1;
    });
    return ranked;
  }

  function lineIsSubway(line) {
    const type = String((line && line.type) || "");
    const name = String((line && line.name) || "");
    if (/旅游|旅遊|专线|專線|客运|客運|长途|長途/.test(type + name)) return false;
    if (/地铁线路|地鐵線路|轨道|軌道|SUBWAY|METRO/i.test(type)) return true;
    return /地铁\s*\d+|\d+\s*号线|\d+\s*號線/.test(name);
  }
  function lineIsBus(line) {
    if (!line || lineIsSubway(line)) return false;
    const blob = [line.type, line.name].join(" ");
    if (/公交|巴士|BUS|班车|班車|旅游|旅遊|专线|專線|客运|客運|长途|長途/i.test(blob)) return true;
    return !!(line.name || line.type);
  }
  function stationPoint(station) {
    return lngLatOf(station && (station.location || station));
  }
  function planDetours(plan, dest) {
    if (!dest) return false;
    return ((plan && plan.segments) || []).some((seg) => {
      const transit = seg.transit;
      if (!transit) return false;
      const on = stationPoint(transit.on_station);
      const off = stationPoint(transit.off_station);
      if (!on || !off) return false;
      return haversineMeters(off, dest) > haversineMeters(on, dest) + 8000;
    });
  }
  function planHasBus(plan) {
    return ((plan && plan.segments) || []).some((seg) => ((seg.transit && seg.transit.lines) || []).some(lineIsBus));
  }
  function planHasSubway(plan) {
    return ((plan && plan.segments) || []).some((seg) => ((seg.transit && seg.transit.lines) || []).some(lineIsSubway));
  }
  function chooseTransferPlan(plans, dest) {
    let list = (plans || []).slice();
    const direct = dest ? list.filter((plan) => !planDetours(plan, dest)) : list;
    if (direct.length) list = direct;
    list.sort((a, b) => (Number(a.time) || 0) - (Number(b.time) || 0));
    const metro = list.find((plan) => !planHasBus(plan));
    const plan = metro || list[0] || null;
    return { plan: plan, hasBus: !!(plan && planHasBus(plan)), metroOnly: !!(plan && planHasSubway(plan) && !planHasBus(plan)), detoured: !!(dest && plan && planDetours(plan, dest)) };
  }
  function parseLineNumber(name) {
    const m = String(name || "").match(/(\d+)\s*[号號][线線]/);
    return m ? m[1] : "";
  }
  function parenGroups(name) {
    const groups = [];
    const re = /[\(（]([^)）]+)[\)）]/g;
    let m;
    while ((m = re.exec(String(name || "")))) groups.push(m[1].trim());
    return groups;
  }
  function isLineAlias(text) {
    const s = String(text || "").replace(/方向$/, "").trim();
    if (!s) return true;
    if (/--|—|－/.test(s)) return false;
    if (/[线線]$/.test(s)) return true;
    return /^(龙华|龍華|罗宝|羅寶|蛇口|环中|環中)$/.test(s);
  }
  function terminalFromPair(text) {
    const raw = String(text || "").trim();
    if (!/--|—|－/.test(raw) && raw.indexOf("-") === -1) return "";
    const parts = raw.split(/--|—|－|-/);
    if (parts.length < 2) return "";
    const dest = parts[parts.length - 1].replace(/方向$/, "").trim();
    if (!dest || isLineAlias(dest)) return "";
    return dest;
  }
  function stopName(stop) {
    if (!stop) return "";
    if (typeof stop === "string") return stop.trim();
    return String(stop.name || "").trim();
  }
  function lineDirection(line, transit) {
    const name = String((line && line.name) || "");
    const groups = parenGroups(name);
    for (let i = 0; i < groups.length; i++) {
      const dest = terminalFromPair(groups[i]);
      if (dest) return dest;
    }
    const arrival =
      stopName(transit && (transit.arrival_stop || transit.off_station)) ||
      stopName(line && (line.arrival_stop || line.end_stop));
    if (arrival && !isLineAlias(arrival)) return arrival.replace(/方向$/, "").trim();
    return "";
  }
  function safeDirection(direction) {
    const dest = String(direction || "").replace(/方向$/, "").trim();
    if (!dest || isLineAlias(dest)) return "";
    return dest;
  }
  function lineMeta(line, transit) {
    const name = (line && line.name) || "";
    const num = parseLineNumber(name);
    const subway = lineIsSubway(line || {});
    return {
      name,
      number: num,
      subway,
      bus: lineIsBus(line || {}),
      color: subway && SZ_LINE_COLORS[num] ? SZ_LINE_COLORS[num] : subway ? "#007AFF" : "#6E6E73",
      label: num ? num + "號線" : subway ? "地鐵" : "公交",
      labelCN: num ? num + "号线" : subway ? "地铁" : "公交",
      labelEN: num ? "Line " + num : subway ? "Metro" : "Bus",
      direction: safeDirection(lineDirection(line || {}, transit)),
    };
  }

  function toHK(text) {
    const map = {
      号: "號", 线: "線", 铁: "鐵", 东: "東", 龙: "龍", 华: "華", 会: "會", 车: "車", 门: "門", 机: "機",
      广: "廣", 医: "醫", 湾: "灣", 罗: "羅", 宝: "寶", 侨: "僑", 学: "學", 国: "國", 际: "際",
      阳: "陽", 园: "園", 场: "場", 乡: "鄉", 区: "區", 纪: "紀", 与: "與", 为: "為", 后: "後",
      发: "發", 云: "雲", 电: "電", 体: "體", 点: "點", 头: "頭", 业: "業", 务: "務", 开: "開",
      关: "關", 长: "長", 时: "時", 间: "間", 过: "過", 进: "進", 运: "運", 远: "遠", 达: "達",
      边: "邊", 选: "選", 图: "圖", 书: "書", 馆: "館", 厅: "廳", 楼: "樓", 层: "層", 厦: "廈",
      总: "總", 院: "院", 站: "站", 桥: "橋", 岛: "島", 岗: "崗", 岭: "嶺", 庙: "廟", 观: "觀",
      圣: "聖", 马: "馬", 丽: "麗", 凤: "鳳", 鸟: "鳥", 鱼: "魚", 盐: "鹽", 钟: "鐘", 钱: "錢",
      银: "銀", 铺: "鋪", 镇: "鎮", 锦: "錦", 链: "鏈", 锁: "鎖", 锅: "鍋", 锋: "鋒", 锐: "銳",
    };
    return String(text || "").replace(/./g, (ch) => map[ch] || ch);
  }
  function stripCompass(text) {
    return String(text || "")
      .replace(/向(正)?(东|南|西|北|东北|东南|西北|西南|東|東北|東南)(方向)?/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }
  function walkMinutes(distance) {
    return Math.max(1, Math.round((Number(distance) || 0) / 45));
  }
  function stepIcon(kind, action) {
    const a = String(action || "");
    if (kind === "arrive") return "🏁";
    if (kind === "transfer") return "🔄";
    if (kind === "metro" || kind === "transit") return "🚇";
    if (kind === "bus") return "🚌";
    if (/左转|左轉|向左/.test(a)) return "⬅️";
    if (/右转|右轉|向右/.test(a)) return "➡️";
    if (/过马路|過馬路|天桥|天橋|地道|地下通道|斑马|斑馬/.test(a)) return "🚸";
    return "⬆️";
  }

  function parseWalkingResult(result) {
    const route = result && result.routes && result.routes[0];
    if (!route) return { mode: "walking", walkMeters: 0, transferCount: 0, totalMinutes: 0, steps: [], path: [], rawWalkSteps: [] };
    const rawWalkSteps = (route.steps || []).map((s) => ({
      instruction: stripCompass(s.instruction || ""),
      action: s.action || "",
      distance: Number(s.distance) || 0,
      start: lngLatOf(s.start_location) || (s.path && lngLatOf(s.path[0])),
      end: lngLatOf(s.end_location) || (s.path && lngLatOf(s.path[s.path.length - 1])),
    }));
    const path = [];
    (route.steps || []).forEach((s) => {
      (s.path || []).forEach((pt) => {
        const ll = lngLatOf(pt);
        if (ll) path.push(ll);
      });
    });
    return {
      mode: "walking",
      walkMeters: Number(route.distance) || 0,
      transferCount: 0,
      totalMinutes: Math.max(1, Math.round((Number(route.time) || 0) / 60)),
      steps: rawWalkSteps,
      rawWalkSteps,
      path,
      hasBus: false,
      metroOnly: false,
      lineLegs: [],
    };
  }

  function parseTransferResult(result, dest) {
    const chosen = chooseTransferPlan(result && result.plans, dest);
    const plan = chosen.plan;
    if (!plan) {
      return { mode: "transfer", walkMeters: 0, transferCount: 0, totalMinutes: 0, steps: [], path: [], hasBus: false, metroOnly: false, lineLegs: [], rawWalkSteps: [], transitUnsuitable: true, reachesHospital: false };
    }
    const steps = [];
    const rawWalkSteps = [];
    const path = [];
    let transitRides = 0;
    (plan.segments || []).forEach((seg) => {
      const walking = seg.walking;
      if (walking && (walking.distance > 0 || (walking.steps && walking.steps.length))) {
        const walkSteps = walking.steps && walking.steps.length ? walking.steps : [];
        if (!walkSteps.length) {
          rawWalkSteps.push({ instruction: "", action: "直行", distance: Number(walking.distance) || 0, start: null, end: null });
        }
        walkSteps.forEach((s) => {
          const item = {
            instruction: stripCompass(s.instruction || ""),
            action: s.action || "",
            distance: Number(s.distance) || 0,
            start: lngLatOf(s.start_location),
            end: lngLatOf(s.end_location),
          };
          rawWalkSteps.push(item);
          (s.path || []).forEach((pt) => {
            const ll = lngLatOf(pt);
            if (ll) path.push(ll);
          });
        });
        steps.push({ kind: "walk", distance: Number(walking.distance) || 0, walkSteps: walkSteps.length ? rawWalkSteps.slice(-walkSteps.length) : rawWalkSteps.slice(-1) });
      }
      const transit = seg.transit;
      if (transit && transit.lines && transit.lines.length) {
        transitRides += 1;
        const meta = lineMeta(transit.lines[0], transit);
        const onName = (transit.on_station && transit.on_station.name) || "";
        const offName = (transit.off_station && transit.off_station.name) || "";
        const via = transit.via_num != null ? Number(transit.via_num) + 1 : "";
        const exitName = (transit.exit && (transit.exit.name || transit.exit)) || "";
        steps.push({
          kind: meta.bus ? "bus" : transitRides > 1 ? "transfer" : "metro",
          line: meta,
          onName,
          offName,
          rideStops: via,
          exitName: exitName ? String(exitName) : "",
          distance: Number(transit.distance) || 0,
        });
        (transit.path || transit.lines[0].path || []).forEach((pt) => {
          const ll = lngLatOf(pt);
          if (ll) path.push(ll);
        });
      }
    });
    const cost = plan.cost != null ? Number(plan.cost) : plan.transit_fee != null ? Number(plan.transit_fee) : null;
    return {
      mode: "transfer",
      walkMeters: Number(plan.walking_distance) || 0,
      transferCount: Math.max(0, transitRides - 1),
      totalMinutes: Math.max(1, Math.round((Number(plan.time) || 0) / 60)),
      steps,
      rawWalkSteps,
      path,
      hasBus: !!chosen.hasBus,
      metroOnly: !!chosen.metroOnly,
      lineLegs: steps.filter((s) => s.line).map((s) => s.line),
      metroCost: cost,
      transitRides,
      transitUnsuitable: !!(chosen.detoured || (dest && Math.round((Number(plan.time) || 0) / 60) > 90)),
      reachesHospital: !dest || !path.length ? false : haversineMeters(path[path.length - 1], dest) < 2500,
    };
  }

  function mergeWalkSteps(raw) {
    const merged = [];
    (raw || []).forEach((step) => {
      const dist = Number(step.distance) || 0;
      const last = merged[merged.length - 1];
      if (last && dist < 25) {
        last.distance += dist;
        last.end = step.end || last.end;
        if (step.instruction) last.instruction = step.instruction;
        return;
      }
      if (last && last.distance < 25) {
        last.distance += dist;
        last.action = step.action || last.action;
        last.instruction = step.instruction || last.instruction;
        last.end = step.end || last.end;
        return;
      }
      merged.push({
        instruction: step.instruction || "",
        action: step.action || "",
        distance: dist,
        start: step.start || null,
        end: step.end || null,
      });
    });
    return merged;
  }

  function landmarkName(poi) {
    return poi && poi.name ? poi.name : "";
  }
  function locName(obj, lang) {
    if (!obj) return "";
    if (typeof obj === "string") return obj;
    return obj[lang] || obj["zh-CN"] || obj["zh-HK"] || "";
  }

  function buildElderCards(parsed, origin, hospital, landmarkPois, lang) {
    const cards = [];
    const pois = landmarkPois || [];
    const zh = lang !== "en";
    function pushWalk(distance, action, landmark) {
      const mins = walkMinutes(distance);
      const mark = landmark ? "[" + landmark + "]" : "";
      let actionText;
      if (lang === "en") actionText = "Walk ~" + mins + " min" + (mark ? " to " + mark : "");
      else if (lang === "zh-CN") actionText = "走约 " + mins + " 分钟（" + Math.round(distance) + "米）";
      else actionText = "行約 " + mins + " 分鐘（" + Math.round(distance) + "米）";
      cards.push({
        kind: "walk",
        icon: stepIcon("walk", action),
        action: actionText,
        landmark: mark || (lang === "en" ? "Follow the large signs" : "沿大字路牌前行"),
        speak: actionText + " " + (mark || ""),
      });
    }

    if (parsed && parsed.transitUnsuitable) {
      const pickup = origin ? (lang === "en" ? origin.pickupZh : locName(origin.pickupLandmark, lang) || origin.pickupZh) : "";
      cards.push({
        kind: "taxi",
        icon: "🚕",
        action: lang === "en" ? "Ask family to book a taxi" : lang === "zh-CN" ? "请家人帮忙叫车" : "叫子女幫手叫車",
        landmark: hospital ? "[" + (lang === "zh-HK" ? hospital.name["zh-HK"] : hospital.name["zh-CN"]) + "]" : "",
        speak: lang === "en" ? "Ask family to book a taxi to the hospital" : "叫子女幫手叫車去醫院",
      });
      pushWalk(180, "直行", pickup);
      cards.push({
        kind: "arrive",
        icon: "🏁",
        action: lang === "en" ? "Arrive" : lang === "zh-CN" ? "到达医院" : "到達醫院",
        landmark: hospital ? "[" + (lang === "zh-HK" ? hospital.name["zh-HK"] : hospital.name["zh-CN"] || hospital.name["zh-HK"]) + "]" : "",
        speak: lang === "en" ? "Arrive" : "到達醫院",
      });
      return cards;
    }
    const segments = (parsed && parsed.steps) || [];
    const hasStructured = segments.some((s) => s.kind && s.kind !== "walk") || (parsed && parsed.rawWalkSteps && parsed.rawWalkSteps.length);
    if (!hasStructured) {
      const start = origin && origin.lnglat;
      const end = hospital && hospital.lnglat;
      const meters = Math.round(haversineMeters(start, end) * 1.2) || 400;
      const near = pois[0];
      pushWalk(Math.min(meters, 280), "直行", landmarkName(near) || (origin && origin.pickupZh) || "");
      if (pois[1]) pushWalk(Math.min(220, meters), "直行", pois[1].name);
      cards.push({
        kind: "arrive",
        icon: "🏁",
        action: lang === "en" ? "Arrive" : lang === "zh-CN" ? "到达" : "到達",
        landmark: hospital ? "[" + (lang === "zh-HK" ? hospital.name["zh-HK"] : hospital.name["zh-CN"] || hospital.name["zh-HK"]) + "]" : "",
        speak: lang === "en" ? "Arrive at the hospital" : "到達醫院",
      });
      return cards.slice(0, 8);
    }

    let walkBucket = [];
    function flushWalk() {
      if (!walkBucket.length) return;
      const merged = mergeWalkSteps(walkBucket);
      merged.forEach((w) => {
        const near = pois.find((p) => p.lnglat && w.end && haversineMeters(p.lnglat, w.end) < 220);
        pushWalk(w.distance || 40, (w.action || "") + " " + (w.instruction || ""), landmarkName(near));
      });
      walkBucket = [];
    }

    segments.forEach((seg) => {
      if (!seg.kind || seg.kind === "walk") {
        walkBucket = walkBucket.concat(seg.walkSteps || parsed.rawWalkSteps || []);
        return;
      }
      flushWalk();
      const line = seg.line || {};
      const on = seg.onName || "";
      const off = seg.offName || "";
      const exit = seg.exitName ? seg.exitName : "";
      const stops = seg.rideStops !== "" && seg.rideStops != null ? seg.rideStops : "";
      let action;
      const lineLabel = lang === "en" ? line.labelEN || line.label : lang === "zh-CN" ? line.labelCN || line.label : line.label;
      const direction = safeDirection(lang === "zh-HK" ? toHK(line.direction) : line.direction);
      const offShow = lang === "zh-HK" ? toHK(off) : off;
      const exitShow = lang === "zh-HK" ? toHK(exit) : exit;
      if (lang === "en") {
        action = (lineLabel || "Metro") + (direction ? " toward " + direction : "") + (stops !== "" ? " · " + stops + " stops" : "");
      } else if (lang === "zh-CN") {
        action = (lineLabel || "地铁") + (direction ? " 往" + direction + "方向" : "") + (stops !== "" ? " · 坐 " + stops + " 站" : "");
      } else {
        action = (lineLabel || "地鐵") + (direction ? " 往" + direction + "方向" : "") + (stops !== "" ? " · 坐 " + stops + " 站" : "");
      }
      const landmark = "[" + (offShow || (lang === "zh-CN" ? "下车" : "落車")) + (exitShow ? " " + exitShow : "") + "]";
      cards.push({
        kind: seg.kind,
        icon: stepIcon(seg.kind, ""),
        line,
        action,
        landmark: lang === "en" ? "Alight at " + landmark : (lang === "zh-CN" ? "在" : "喺") + landmark + (lang === "zh-CN" ? "下车" : "落車"),
        speak: action + " " + landmark,
        board: on,
      });
    });
    flushWalk();
    if (!cards.length) {
      pushWalk(parsed.walkMeters || 300, "直行", origin && origin.pickupZh);
    }
    cards.push({
      kind: "arrive",
      icon: "🏁",
      action: lang === "en" ? "Arrive" : lang === "zh-CN" ? "到达医院" : "到達醫院",
      landmark: hospital ? "[" + (lang === "zh-HK" ? hospital.name["zh-HK"] : hospital.name["zh-CN"] || hospital.name["zh-HK"]) + "]" : "",
      speak: lang === "en" ? "Arrive" : "到達醫院",
    });

    while (cards.length > 8) {
      let idx = -1;
      for (let i = 0; i < cards.length - 1; i++) {
        if (cards[i].kind === "walk" && cards[i + 1].kind === "walk") {
          idx = i;
          break;
        }
      }
      if (idx < 0) break;
      cards[idx].action = cards[idx].action;
      cards[idx].landmark = cards[idx + 1].landmark;
      cards.splice(idx + 1, 1);
    }
    if (cards.length < 4 && parsed && parsed.walkMeters) {
      cards.splice(Math.max(0, cards.length - 1), 0, {
        kind: "walk",
        icon: "⬆️",
        action: lang === "en" ? "Walk ~2 min to [医院入口]" : lang === "zh-CN" ? "走约 2 分钟（90米）" : "行約 2 分鐘（90米）",
        landmark: lang === "en" ? "[医院入口]" : "[醫院入口]",
        speak: lang === "en" ? "Walk to the hospital entrance" : "行到醫院入口",
      });
    }
    return cards.slice(0, 8);
  }

  function estimateMetroFare(parsed, origin, hospital) {
    if (parsed && parsed.metroCost != null && !isNaN(parsed.metroCost) && parsed.metroCost > 0) {
      return { amount: Math.round(parsed.metroCost), approx: false };
    }
    const km = haversineMeters(origin.lnglat, hospital.lnglat) / 1000;
    const amount = km > 40 ? 80 : Math.max(2, Math.round(2 + km * 0.6));
    return { amount, approx: true };
  }

  function estimateTaxiFare(distanceMeters) {
    const km = Math.max(0, (Number(distanceMeters) || 0) / 1000);
    const fare = km <= 2 ? 10 : 10 + (km - 2) * 2.7;
    return Math.max(10, Math.round(fare));
  }

  function parseDrivingResult(result, origin, hospital) {
    const route = result && result.routes && result.routes[0];
    const distance = route ? Number(route.distance) || 0 : haversineMeters(origin.lnglat, hospital.lnglat);
    const minutes = route ? Math.max(1, Math.round((Number(route.time) || 0) / 60)) : Math.max(8, Math.round(distance / 400));
    let taxi = null;
    if (result && result.taxi_cost != null && result.taxi_cost !== "") taxi = Number(result.taxi_cost);
    if ((taxi == null || isNaN(taxi)) && route && route.taxi_cost != null) taxi = Number(route.taxi_cost);
    const approx = taxi == null || isNaN(taxi);
    if (approx) taxi = estimateTaxiFare(distance);
    const path = [];
    if (route && route.steps) {
      route.steps.forEach((s) => {
        (s.path || []).forEach((pt) => {
          const ll = lngLatOf(pt);
          if (ll) path.push(ll);
        });
      });
    }
    if (path.length < 2 && origin && hospital) path.push(origin.lnglat, hospital.lnglat);
    return {
      distance,
      minutes,
      taxiCost: Math.round(taxi),
      approx,
      path,
      status: route ? "complete" : "estimate",
      originId: origin && origin.id,
      hospitalId: hospital && hospital.id,
    };
  }

  function fallbackRouteEstimate(origin, hospital) {
    const meters = haversineMeters(origin.lnglat, hospital.lnglat);
    const walkMeters = Math.round(Math.min(meters * 1.15, 1600));
    return {
      mode: "estimate",
      walkMeters,
      transferCount: meters > 2500 ? 1 : 0,
      totalMinutes: Math.max(8, Math.round(walkMeters / 45 + meters / 400)),
      steps: [],
      rawWalkSteps: [],
      path: [origin.lnglat, hospital.lnglat],
      hasBus: false,
      metroOnly: false,
      lineLegs: [],
      estimated: true,
      transitUnsuitable: hospital.city === "廣州市",
      reachesHospital: false,
    };
  }

  function hospitalMatchesPayments(hospital, selectedPayments) {
    if (!selectedPayments || !selectedPayments.length) return true;
    return selectedPayments.some((p) => (hospital.payments || []).indexOf(p) !== -1);
  }

  function parseIntent(text, data) {
    const raw = String(text || "");
    const out = {
      age: null,
      soreLegs: false,
      noBus: false,
      specialty: "",
      payments: [],
      rain: false,
      originId: "",
      hospitalHint: "",
      lessWalk: false,
      easiestPort: false,
      preferFast: false,
    };
    const age = raw.match(/(\d{2})\s*(歲|岁|years?|yo)?/i);
    if (age) out.age = Number(age[1]);
    if (/腳|脚|腿|行得耐|走不远|走不遠|少行|少走|唔行得耐|sore|legs?|less walk/i.test(raw)) {
      out.soreLegs = true;
      out.lessWalk = true;
    }
    if (/最省力|少走路|少行路|easier port|less walking/i.test(raw)) out.lessWalk = true;
    if (/最省力關口|最省力口岸|最省力关口|easiest port/i.test(raw)) out.easiestPort = true;
    if (/快啲|快點|快点|快些|faster|想快/i.test(raw)) out.preferFast = true;
    if (/巴士|公交|bus|唔想搭|不想坐|no bus|不搭/i.test(raw)) out.noBus = true;
    if (/落雨|落大雨|下雨|暴雨|大雨|rain/i.test(raw)) out.rain = true;
    if (/中醫|中医|tcm/i.test(raw)) out.specialty = "tcm";
    else if (/高血壓|高血压|糖尿|慢病|覆診|复诊|chronic|hypertension|diabetes|follow-up/i.test(raw)) out.specialty = "chronic";
    else if (/骨科|康復|康复|rehab|ortho/i.test(raw)) out.specialty = "rehab";
    else if (/牙|dental/i.test(raw)) out.specialty = "dental";
    else if (/全科|general/i.test(raw)) out.specialty = "general";
    if (/醫療券|医疗券|voucher/i.test(raw)) out.payments.push("hk_voucher");
    if (/廣東醫保|广东医保|medicare/i.test(raw)) out.payments.push("gd_medicare");
    if (/商保|保險直付|保险直付|直付|insurance|direct billing/i.test(raw)) out.payments.push("commercial_direct");
    (data.origins || []).forEach((o) => {
      const names = [o.name["zh-HK"], o.name["zh-CN"], o.name.en, o.id];
      if (names.some((n) => n && raw.indexOf(n) !== -1)) out.originId = o.id;
      if (/福田/.test(raw) && o.id === "futian_port" && !/高鐵|高铁|high-speed|hsr/i.test(raw)) out.originId = "futian_port";
      if (/羅湖|罗湖|luohu/i.test(raw) && o.id === "luohu_port") out.originId = "luohu_port";
      if (/深圳灣|深圳湾|shenzhen bay/i.test(raw) && o.id === "szbay_port") out.originId = "szbay_port";
      if (/蓮塘|莲塘|liantang/i.test(raw) && o.id === "liantang_port") out.originId = "liantang_port";
      if (/高鐵|高铁|high-speed|hsr/i.test(raw) && o.id === "futian_hsr") out.originId = "futian_hsr";
    });
    return out;
  }

  function speechLang(lang) {
    if (lang === "en") return "en-US";
    if (lang === "zh-CN") return "zh-CN";
    return "zh-HK";
  }

  global.CareEngine = {
    clamp,
    haversineMeters,
    lngLatOf,
    enqueueAmap,
    cacheGet,
    weatherIsTough,
    computeSpatialResistance,
    computeSandboxScores,
    parseWalkingResult,
    parseTransferResult,
    buildElderCards,
    estimateMetroFare,
    estimateTaxiFare,
    parseDrivingResult,
    fallbackRouteEstimate,
    hospitalMatchesPayments,
    parseIntent,
    lineDirection,
    safeDirection,
    speechLang,
    walkMinutes,
    stripCompass,
    SZ_LINE_COLORS,
    GAP_MS,
    PLACE_SEARCH_CAP,
  };
})(window);

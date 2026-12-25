/* app.js — 三視角、三語、快取重繪。語言或角色切換不重發高德請求。 */
(function () {
  "use strict";

  const E = window.CareEngine;
  const I18N = window.CareI18n;
  const DATA = window.APP_DATA;
  const $ = (id) => document.getElementById(id);

  const state = {
    lang: localStorage.getItem("baycare.lang") || "zh-HK",
    role: "family",
    originId: "futian_port",
    hospitalId: "smu_szh",
    payments: ["hk_voucher"],
    specialty: "tcm",
    returnMode: false,
    simulateTough: false,
    weather: { shenzhen: null, guangzhou: null, failed: false },
    tough: false,
    amapReady: false,
    routeMap: null,
    sandboxMap: null,
    phoneMap: null,
    parsed: null,
    routeStatusKey: "",
    driving: null,
    resistance: null,
    cards: [],
    cardIndex: 0,
    landmarks: [],
    amenities: { pharmacy: 0, park: 0, food: 0, hotel: 0 },
    amenityPois: [],
    bufferCount: 0,
    board: "rank",
    rankRows: [],
    portRows: [],
    divertOriginId: "",
    chart: null,
    rankedZones: [],
    focusZoneId: "zone_qianhai",
    scanByZone: {},
    insureLayer: false,
    planning: false,
    planQueued: false,
    preferTop: false,
    preferEasiestPort: false,
    hospitalLocked: false,
    preferFast: false,
    trip: null,
    aiText: "",
    sentenceText: "",
    lastIntent: null,
    facilityRows: [],
    facilityStatusKey: "facilityLoading",
    facilityLoading: false,
    portCompareRows: [],
    portCompareStatusKey: "portCompareLoading",
    compareBefore: null,
    lookupSteps: [],
    pendingLookup: null,
    allowCrossCity: false,
    fenceStep: 0,
    tcmStep: 0,
    originTouched: false,
    hospitalChangedFrom: "",
    matchHospitalId: "",
    checkin: null,
    checkinBusy: false,
    checkinPlaceBusy: false,
    placeConfirm: null,
    placeConfirmBusy: false,
  };

  const CHECKIN_KEY = "baycare.checkin.v1";

  const TRIP_PREFS_KEY = "baycare.trip.v1";

  function saveTripPrefs() {
    try {
      localStorage.setItem(TRIP_PREFS_KEY, JSON.stringify({
        originId: state.originId,
        hospitalId: state.hospitalId,
        specialty: state.specialty,
        payments: state.payments,
        simulateTough: !!state.simulateTough,
      }));
    } catch (e) {}
  }
  function loadTripPrefs() {
    try {
      const raw = localStorage.getItem(TRIP_PREFS_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (saved.originId && originById(saved.originId)) {
        state.originId = saved.originId;
        if (saved.originId !== "futian_port") state.originTouched = true;
      }
      if (saved.specialty) state.specialty = saved.specialty;
      if (Array.isArray(saved.payments)) {
        state.payments = saved.payments.filter((p) => p === "hk_voucher" || p === "gd_medicare");
      }
      if (saved.hospitalId && hospitalById(saved.hospitalId)) {
        const hospital = hospitalById(saved.hospitalId);
        const specOk = (hospital.specialties || []).indexOf(state.specialty) !== -1;
        if (specOk && E.hospitalMatchesPayments(hospital, state.payments)) {
          state.hospitalId = saved.hospitalId;
          state.hospitalLocked = true;
        }
      }
      state.simulateTough = !!saved.simulateTough;
    } catch (e) {}
  }
  function requestedView() {
    try {
      const params = new URLSearchParams(window.location.search);
      return params.get("view") === "elder" ? "elder" : "family";
    } catch (e) {
      return "family";
    }
  }

  function committedOrigin() {
    return originById((state.trip && state.trip.originId) || state.originId);
  }
  function committedHospital() {
    return hospitalById((state.trip && state.trip.hospitalId) || state.hospitalId);
  }
  function tripIsCurrent() {
    return !!(state.trip && state.trip.originId === state.originId && state.trip.hospitalId === state.hospitalId);
  }
  function hospitalFits(hospital, specialty, payments) {
    if (!hospital) return false;
    const spec = specialty || state.specialty;
    const pays = payments || state.payments;
    return (hospital.specialties || []).indexOf(spec) !== -1 && E.hospitalMatchesPayments(hospital, pays);
  }
  function bestMatchingHospital() {
    const origin = originById(state.originId);
    const list = DATA.hospitals.filter((h) => hospitalFits(h));
    if (!list.length) return null;
    if (state.allowCrossCity) return list[0];
    const local = list.filter((h) => !origin || h.city === origin.city);
    return local[0] || list[0];
  }
  function specLabel() {
    return t({ tcm: "specTcm", chronic: "specChronic", rehab: "specRehab", dental: "specDental", general: "specGeneral" }[state.specialty] || "specGeneral");
  }
  function fitProblem(hospital) {
    if (!hospital) return null;
    const specOk = (hospital.specialties || []).indexOf(state.specialty) !== -1;
    const payOk = E.hospitalMatchesPayments(hospital, state.payments);
    if (specOk && payOk) return null;
    const needs = [];
    if (!specOk) needs.push(specLabel());
    if (!payOk) {
      const payKey = { hk_voucher: "payVoucher", gd_medicare: "payMedicare" };
      (state.payments || []).forEach((p) => needs.push(t(payKey[p] || p)));
    }
    return { needs: needs, match: bestMatchingHospital() };
  }
  function transferText(n) {
    const count = Number(n) || 0;
    if (state.lang === "en") return count === 1 ? "1 transfer" : count + " transfers";
    return count + t("timesUnit");
  }
  function clearMaps() {
    [state.routeMap, state.phoneMap].forEach((map) => {
      try { if (map) map.clearMap(); } catch (e) {}
    });
  }
  function markRouteDirty() {
    const changed = !tripIsCurrent();
    if (!changed) return;
    state.routeStatusKey = "planning";
    if ($("route-status")) $("route-status").textContent = t("planning");
    if ($("fare-text")) $("fare-text").textContent = "—";
    if ($("poi-chips") && (!state.trip || state.trip.hospitalId !== state.hospitalId)) $("poi-chips").innerHTML = "";
    state.portCompareRows = [];
    state.portRows = [];
    state.portCompareStatusKey = "portCompareLoading";
    state.placeConfirm = null;
    renderPlaceConfirm();
    clearMaps();
  }
  function showPendingSurfaces() {
    const origin = originById(state.originId);
    const hospital = hospitalById(state.hospitalId);
    const portName = origin ? loc(origin.name) : "—";
    const hospitalName = hospital ? loc(hospital.name) : "—";
    if ($("conclusion-title")) $("conclusion-title").textContent = t("planningTrip", { port: portName, hospital: hospitalName });
    if ($("conclusion-port")) $("conclusion-port").textContent = portName;
    if ($("conclusion-hospital")) $("conclusion-hospital").textContent = hospitalName;
    if ($("conclusion-mode")) $("conclusion-mode").textContent = t("planningFare");
    if ($("conclusion-fare")) $("conclusion-fare").textContent = "—";
    if ($("conclusion-why")) $("conclusion-why").textContent = "";
    if ($("conclusion-next")) $("conclusion-next").textContent = "";
    if ($("glance-this")) $("glance-this").textContent = portName;
    if ($("glance-easy")) $("glance-easy").textContent = t("planningFare");
    if ($("glance-why")) $("glance-why").textContent = t("glancePending");
    if ($("btn-divert")) $("btn-divert").classList.add("hidden");
    if ($("route-target")) $("route-target").textContent = t("routingTo") + " " + portName + " → " + hospitalName;
    if ($("route-status")) $("route-status").textContent = t("planning");
    if ($("fare-text")) $("fare-text").textContent = t("planningFare");
    renderPlaceConfirm();
    if ($("family-taxi-line")) $("family-taxi-line").textContent = t("planningFare");
    if ($("btn-family-taxi")) $("btn-family-taxi").textContent = t("taxiHelp");
    if ($("elder-progress")) $("elder-progress").textContent = t("planningFare");
    if ($("elder-dest")) $("elder-dest").textContent = hospitalName;
    if ($("elder-route")) $("elder-route").textContent = portName + " → " + hospitalName;
    if ($("elder-fare")) $("elder-fare").textContent = t("planningFare");
    if ($("elder-action")) $("elder-action").textContent = t("planning");
    if ($("elder-land")) $("elder-land").textContent = "";
    if ($("elder-metro")) $("elder-metro").textContent = t("metroBtn");
    if ($("elder-taxi")) $("elder-taxi").textContent = t("taxiHelp");
    if ($("phone-sync-line")) $("phone-sync-line").textContent = t("planningSame", { hospital: hospitalName });
    if ($("sentence-suggest") && state.sentenceText) $("sentence-suggest").textContent = t("planning");
  }
  function renderHospitalFit() {
    const box = $("hospital-fit");
    if (!box) return;
    const hospital = hospitalById(state.hospitalId);
    const problem = fitProblem(hospital);
    if (!problem) {
      box.classList.add("hidden");
      state.matchHospitalId = "";
      if ($("hospital-fit-text")) $("hospital-fit-text").textContent = "";
      return;
    }
    box.classList.remove("hidden");
    const need = problem.needs.join("、");
    if (problem.match) {
      state.matchHospitalId = problem.match.id;
      $("hospital-fit-text").textContent = t("mismatchLine", {
        hospital: loc(hospital.name),
        need: need,
        name: loc(problem.match.name),
      });
      $("btn-use-match").classList.remove("hidden");
      $("btn-use-match").textContent = t("mismatchBtn", { name: loc(problem.match.name) });
    } else {
      state.matchHospitalId = "";
      $("hospital-fit-text").textContent = t("mismatchNone", { hospital: loc(hospital.name), need: need });
      $("btn-use-match").classList.add("hidden");
    }
  }

  function t(key, vars) {
    return I18N.t(state.lang, key, vars);
  }
  function loc(obj) {
    if (!obj) return "";
    if (typeof obj === "string") return obj;
    return obj[state.lang] || obj["zh-HK"] || obj.en || "";
  }
  function originById(id) {
    return DATA.origins.find((o) => o.id === id);
  }
  function hospitalById(id) {
    return DATA.hospitals.find((h) => h.id === id);
  }
  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }
  function toast(msg) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.add("hidden"), 2000);
  }
  function log(msg) {
    const body = $("log-body");
    if (!body) return;
    const line = document.createElement("div");
    line.textContent = msg;
    body.appendChild(line);
    body.scrollTop = body.scrollHeight;
  }
  function plainLog(kind, detail) {
    log(kind + (detail ? " · " + detail : ""));
  }

  function applyStaticI18n() {
    document.documentElement.lang = state.lang;
    document.title = t("docTitle");
    document.querySelectorAll("[data-i18n]").forEach((el) => {
      el.textContent = t(el.getAttribute("data-i18n"));
    });
    document.querySelectorAll("[data-i18n-placeholder]").forEach((el) => {
      el.setAttribute("placeholder", t(el.getAttribute("data-i18n-placeholder")));
    });
    document.querySelectorAll("[data-i18n-aria]").forEach((el) => {
      el.setAttribute("aria-label", t(el.getAttribute("data-i18n-aria")));
    });
    document.querySelectorAll("#lang-switch button, #elder-lang button").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-lang") === state.lang);
    });
    ["map-en-note", "phone-map-en-note"].forEach((id) => {
      if ($(id)) $(id).classList.toggle("hidden", state.lang !== "en");
    });
    const chips = ["chip1", "chip2", "chip3"]
      .map((k) => '<button type="button" class="ai-chip" data-chip="' + k + '">' + escapeHtml(t(k)) + "</button>")
      .join("");
    if ($("ai-chips")) $("ai-chips").innerHTML = chips;
    if ($("sentence-chips")) $("sentence-chips").innerHTML = chips;
  }

  function setMapLang(map) {
    if (!map || !map.setLang) return;
    try {
      map.setLang(state.lang === "en" ? "en" : "zh_cn");
    } catch (e) {
      plainLog(t("mapTitle"), t("offlineRoute"));
    }
  }
  function fitMap(map) {
    if (!map) return;
    try {
      if (map.resize) map.resize();
      if (map.setFitView) map.setFitView();
    } catch (e) {}
  }

  function pluginReady(name) {
    return new Promise((resolve) => {
      if (!window.AMap) return resolve(false);
      if (window.AMap[name]) return resolve(true);
      try {
        AMap.plugin(["AMap." + name], () => resolve(!!window.AMap[name]));
      } catch (e) {
        resolve(false);
      }
    });
  }

  function initRouteMap() {
    try {
      $("map-route").innerHTML = "";
      state.routeMap = new AMap.Map("map-route", { zoom: 13, center: [114.06, 22.53], viewMode: "2D" });
      setMapLang(state.routeMap);
      state.amapReady = true;
      plainLog(t("mapTitle"), t("liveRoute"));
    } catch (e) {
      state.amapReady = false;
      plainLog(t("mapTitle"), t("offlineRoute"));
    }
  }

  function initPhoneMap() {
    if (state.phoneMap || !window.AMap) return;
    try {
      $("map-phone").innerHTML = "";
      state.phoneMap = new AMap.Map("map-phone", { zoom: 13, center: [114.06, 22.53], viewMode: "2D" });
      setMapLang(state.phoneMap);
      state.phoneMap.on("complete", () => {
        const origin = committedOrigin();
        const hospital = committedHospital();
        const parsed = state.trip ? state.trip.parsed : state.parsed;
        if (origin && hospital && parsed) paintRoute(state.phoneMap, origin, hospital, parsed);
      });
    } catch (e) {
      state.phoneMap = null;
    }
  }

  function initSandboxMap() {
    if (state.sandboxMap || !window.AMap) return;
    try {
      $("map-sandbox").innerHTML = "";
      state.sandboxMap = new AMap.Map("map-sandbox", { zoom: 11, center: [114.05, 22.535], viewMode: "2D" });
      setMapLang(state.sandboxMap);
      plainLog(t("sandboxMap"), t("liveRoute"));
    } catch (e) {
      plainLog(t("sandboxMap"), t("offlineRoute"));
    }
  }

  function liveWeather(city) {
    return new Promise((resolve) => {
      pluginReady("Weather").then((ok) => {
        if (!ok) return resolve({ status: "error", live: null });
        try {
          const weather = new AMap.Weather();
          const timer = setTimeout(() => resolve({ status: "error", live: null }), 8000);
          weather.getLive(city, (err, data) => {
            clearTimeout(timer);
            if (err || !data) return resolve({ status: "error", live: null });
            resolve({
              status: "complete",
              live: { weather: data.weather, temperature: data.temperature, city: data.city || city },
            });
          });
        } catch (e) {
          resolve({ status: "error", live: null });
        }
      });
    });
  }

  function loadWeather() {
    return Promise.all([
      E.enqueueAmap("weather:深圳", () => liveWeather("深圳市")),
      E.enqueueAmap("weather:广州", () => liveWeather("广州市")),
    ])
      .then((pair) => {
        state.weather.shenzhen = pair[0].live;
        state.weather.guangzhou = pair[1].live;
        state.weather.failed = !pair[0].live && !pair[1].live;
        plainLog(t("weatherTitle"), state.weather.failed ? t("weatherFallback") : t("tagLive"));
        refreshTough();
        renderWeather();
      })
      .catch(() => {
        state.weather.failed = true;
        refreshTough();
        renderWeather();
      });
  }

  function refreshTough() {
    const hospital = hospitalById(state.hospitalId);
    const live = hospital && hospital.city === "廣州市" ? state.weather.guangzhou || state.weather.shenzhen : state.weather.shenzhen || state.weather.guangzhou;
    state.tough = E.weatherIsTough(live, state.simulateTough) || E.weatherIsTough(state.weather.shenzhen, false) || E.weatherIsTough(state.weather.guangzhou, false);
    if (state.simulateTough) state.tough = true;
  }

  function weatherWord(text) {
    const raw = String(text || "");
    if (state.lang === "en") {
      const map = { 晴: "Sunny", 多云: "Cloudy", 阴: "Overcast", 雾: "Fog", 雨: "Rain", 小雨: "Light rain", 中雨: "Rain", 大雨: "Heavy rain", 雷阵雨: "Thunderstorm", 雪: "Snow" };
      const word = map[raw] || raw;
      return /[\u3400-\u9fff]/.test(word) ? "Weather update" : word;
    }
    if (state.lang === "zh-HK") {
      const map = { 多云: "多雲", 阴: "陰", 雾: "霧", 雷阵雨: "雷陣雨" };
      return map[raw] || raw;
    }
    return raw;
  }
  function cityWord(text) {
    const raw = String(text || "");
    if (state.lang === "en") {
      if (/深圳/.test(raw)) return "Shenzhen";
      if (/广州|廣州/.test(raw)) return "Guangzhou";
      return raw;
    }
    if (state.lang === "zh-HK") {
      if (/广州/.test(raw)) return "廣州市";
      if (/深圳/.test(raw)) return "深圳市";
    }
    return raw;
  }

  function renderWeather() {
    const bits = [];
    [state.weather.shenzhen, state.weather.guangzhou].forEach((live) => {
      if (live) bits.push(cityWord(live.city) + " " + weatherWord(live.weather) + " " + (live.temperature || "") + "°C");
    });
    if (!bits.length) {
      $("weather-text").textContent = t("weatherFallback");
    } else {
      const live = hospitalById(state.hospitalId) && hospitalById(state.hospitalId).city === "廣州市"
        ? state.weather.guangzhou || state.weather.shenzhen
        : state.weather.shenzhen || state.weather.guangzhou;
      const liveTough = E.weatherIsTough(live, false);
      const tag = liveTough ? (/雨|雷|雪|rain|thunder|storm/i.test(String((live && live.weather) || "")) ? t("weatherRain") : t("weatherHot")) : t("weatherOk");
      $("weather-text").textContent = bits.join(" · ") + " · " + tag;
    }
    if ($("weather-sim")) {
      $("weather-sim").textContent = t("weatherSim");
      $("weather-sim").classList.toggle("hidden", !state.simulateTough);
    }
    if (!tripIsCurrent()) {
      $("fare-text").textContent = t("planningFare");
      return;
    }
    const metro = state.parsed && state.routeOrigin && state.routeHospital ? E.estimateMetroFare(state.parsed, state.routeOrigin, state.routeHospital) : null;
    const drive = currentDrive();
    if (!metro || !drive) {
      $("fare-text").textContent = "—";
      return;
    }
    const taxiLabel = (drive.approx ? t("approx") + " " : "") + t("yuan") + drive.taxiCost;
    $("fare-text").textContent =
      t("metroFare") + " " + t("yuan") + metro.amount + " · " + state.parsed.totalMinutes + t("minutes") +
      " · " + t("taxiFare") + " " + taxiLabel + " · " + drive.minutes + t("minutes");
    renderTripFare();
    renderConclusion();
  }

  function liveTransfer(origin, hospital) {
    return new Promise((resolve) => {
      pluginReady("Transfer").then((ok) => {
        if (!ok) return resolve({ status: "error", parsed: null });
        try {
          const transfer = new AMap.Transfer({
            city: origin.city,
            cityd: hospital.city,
            policy: AMap.TransferPolicy ? AMap.TransferPolicy.LEAST_TIME : 0,
          });
          if (transfer.setCity) transfer.setCity(origin.city);
          if (transfer.setCityd) transfer.setCityd(hospital.city);
          const timer = setTimeout(() => resolve({ status: "error", parsed: null }), 12000);
          transfer.search(origin.lnglat, hospital.lnglat, (status, result) => {
            clearTimeout(timer);
            plainLog(t("lookupCallRoute"), status === "complete" ? t("liveRoute") : t("offlineRoute"));
            resolve({ status: status, parsed: status === "complete" ? E.parseTransferResult(result, hospital.lnglat) : null });
          });
        } catch (e) {
          resolve({ status: "error", parsed: null });
        }
      });
    });
  }

  function liveWalking(origin, hospital) {
    return new Promise((resolve) => {
      pluginReady("Walking").then((ok) => {
        if (!ok) return resolve({ status: "error", parsed: null });
        try {
          const walking = new AMap.Walking();
          const timer = setTimeout(() => resolve({ status: "error", parsed: null }), 12000);
          walking.search(origin.lnglat, hospital.lnglat, (status, result) => {
            clearTimeout(timer);
            resolve({ status: status, parsed: status === "complete" ? E.parseWalkingResult(result) : null });
          });
        } catch (e) {
          resolve({ status: "error", parsed: null });
        }
      });
    });
  }

  function liveDriving(origin, hospital) {
    return new Promise((resolve) => {
      pluginReady("Driving").then((ok) => {
        if (!ok) return resolve({ status: "error", drive: E.parseDrivingResult(null, origin, hospital) });
        try {
          const driving = new AMap.Driving({ policy: AMap.DrivingPolicy ? AMap.DrivingPolicy.LEAST_TIME : 0 });
          const timer = setTimeout(() => resolve({ status: "error", drive: E.parseDrivingResult(null, origin, hospital) }), 12000);
          driving.search(origin.lnglat, hospital.lnglat, (status, result) => {
            clearTimeout(timer);
            resolve({ status: status === "complete" ? "complete" : "error", drive: E.parseDrivingResult(status === "complete" ? result : null, origin, hospital) });
          });
        } catch (e) {
          resolve({ status: "error", drive: E.parseDrivingResult(null, origin, hospital) });
        }
      });
    });
  }

  function liveNear(keyword, center, radius, city) {
    return new Promise((resolve) => {
      pluginReady("PlaceSearch").then((ok) => {
        if (!ok) return resolve({ status: "error", count: 0, pois: [] });
        try {
          const ps = new AMap.PlaceSearch({ city: city || "", pageSize: 20, extensions: "base" });
          const timer = setTimeout(() => resolve({ status: "error", count: 0, pois: [] }), 8000);
          ps.searchNearBy(keyword, center, radius, (status, result) => {
            clearTimeout(timer);
            const pois = (result && result.poiList && result.poiList.pois) || [];
            const count = result && result.poiList && result.poiList.count != null ? Number(result.poiList.count) : pois.length;
            resolve({
              status: status === "complete" ? "complete" : "error",
              count: status === "complete" ? count : 0,
              pois: pois.map((p) => ({ name: p.name, lnglat: E.lngLatOf(p.location) })),
            });
          });
        } catch (e) {
          resolve({ status: "error", count: 0, pois: [] });
        }
      });
    });
  }

  function searchTransfer(origin, hospital) {
    return E.enqueueAmap("transfer:" + origin.id + ":" + hospital.id, () => liveTransfer(origin, hospital));
  }
  function searchWalking(origin, hospital) {
    return E.enqueueAmap("walking:" + origin.id + ":" + hospital.id, () => liveWalking(origin, hospital));
  }
  function driveMatches(drive, origin, hospital) {
    return !!(drive && origin && hospital && drive.originId === origin.id && drive.hospitalId === hospital.id && drive.taxiCost != null);
  }
  function currentDrive() {
    const origin = committedOrigin();
    const hospital = committedHospital();
    if (state.tripFare && driveMatches(state.tripFare, origin, hospital)) return state.tripFare;
    const drive = (state.trip && state.trip.driving) || state.driving;
    if (driveMatches(drive, origin, hospital)) return drive;
    if (origin && hospital) return E.parseDrivingResult(null, origin, hospital);
    return { taxiCost: "—", minutes: "—", approx: true };
  }
  function pinTripFare(drive, origin, hospital) {
    if (!driveMatches(drive, origin, hospital)) {
      state.tripFare = null;
      return;
    }
    state.tripFare = {
      taxiCost: drive.taxiCost,
      minutes: drive.minutes,
      approx: !!drive.approx,
      path: drive.path || [],
      status: drive.status,
      originId: origin.id,
      hospitalId: hospital.id,
    };
  }
  function fareLineText(drive) {
    const item = drive || currentDrive();
    return t("taxiFare") + " " + (item.approx ? t("approx") + " " : "") + t("yuan") + item.taxiCost + " · " + item.minutes + t("minutes");
  }
  function recommendedFareLine() {
    const parsed = state.trip ? state.trip.parsed : state.parsed;
    const resistance = state.trip ? state.trip.resistance : state.resistance;
    const origin = committedOrigin();
    const hospital = committedHospital();
    const drive = currentDrive();
    if (tripUsesTaxi(parsed, resistance) || !parsed || !origin || !hospital) return fareLineText(drive);
    const metro = E.estimateMetroFare(parsed, origin, hospital);
    return t("metroFare") + " " + t("yuan") + metro.amount + " · " + parsed.totalMinutes + t("minutes");
  }
  function renderTripFare() {
    if (!tripIsCurrent()) {
      showPendingSurfaces();
      return t("planningFare");
    }
    const drive = currentDrive();
    const fareLine = recommendedFareLine();
    const parsed = state.trip ? state.trip.parsed : state.parsed;
    const resistance = state.trip ? state.trip.resistance : state.resistance;
    const hot = state.tough || state.returnMode || (parsed && parsed.hasBus) || (resistance && resistance.total > 60) || tripUsesTaxi(parsed, resistance);
    if ($("family-taxi-line")) $("family-taxi-line").textContent = fareLine + (hot ? " · " + t("easier") : "");
    if ($("elder-fare")) $("elder-fare").textContent = fareLine;
    const taxiFare = (drive.approx ? t("approx") + " " : "") + t("yuan") + drive.taxiCost;
    if ($("btn-family-taxi")) $("btn-family-taxi").textContent = t("taxiHelpFare", { fare: taxiFare });
    const hospital = committedHospital();
    if ($("phone-sync-line") && hospital) {
      $("phone-sync-line").innerHTML = escapeHtml(t("sameTrip") + " · " + loc(hospital.name)) + ' · <span class="fare-keep">' + escapeHtml(fareLine) + "</span>";
    }
    return fareLine;
  }
  function searchDriving(origin, hospital) {
    return E.enqueueAmap("driving:" + origin.id + ":" + hospital.id, () => liveDriving(origin, hospital)).then((res) => {
      if (driveMatches(res.drive, origin, hospital)) return res;
      return { status: "error", drive: E.parseDrivingResult(null, origin, hospital) };
    });
  }
  function searchNear(keyword, center, radius, city) {
    const key = "near:" + keyword + ":" + center[0].toFixed(4) + "," + center[1].toFixed(4) + ":" + radius;
    return E.enqueueAmap(key, () => liveNear(keyword, center, radius, city));
  }

  function liveKeywordSearch(keyword, city) {
    return new Promise((resolve) => {
      pluginReady("PlaceSearch").then((ok) => {
        if (!ok) return resolve({ status: "error", pois: [] });
        try {
          const ps = new AMap.PlaceSearch({ city: city || "", pageSize: 10, extensions: "base" });
          const timer = setTimeout(() => resolve({ status: "error", pois: [] }), 8000);
          ps.search(keyword, (status, result) => {
            clearTimeout(timer);
            const pois = (result && result.poiList && result.poiList.pois) || [];
            resolve({
              status: status === "complete" ? "complete" : "error",
              pois: pois.map((p) => ({
                name: p.name || "",
                address: p.address || "",
                lnglat: E.lngLatOf(p.location),
              })),
            });
          });
        } catch (e) {
          resolve({ status: "error", pois: [] });
        }
      });
    });
  }
  function amapCity(city) {
    return String(city || "").replace(/廣/g, "广").replace(/國/g, "国");
  }
  function searchKeyword(keyword, city) {
    const cityName = amapCity(city);
    return E.enqueueAmap("keyword:" + keyword + ":" + cityName, () => liveKeywordSearch(keyword, cityName));
  }
  function searchPlace(lnglat, lang) {
    const key = "regeo:" + Number(lnglat[0]).toFixed(5) + "," + Number(lnglat[1]).toFixed(5) + ":" + lang;
    return E.enqueueAmap(key, () => reverseGeocodePlace(lnglat, lang).then((res) => ({
      status: res.status === "ok" ? "complete" : "error",
      name: res.name || "",
    }))).then((res) => ({
      status: res.status === "complete" && res.name ? "ok" : "error",
      name: res.name || "",
    }));
  }
  function searchHospitalPin(lnglat, lang, hospital) {
    const key = "regeo-hosp:" + (hospital && hospital.id) + ":" + Number(lnglat[0]).toFixed(5) + "," + Number(lnglat[1]).toFixed(5) + ":" + lang;
    return E.enqueueAmap(key, () => reverseGeocodeHospitalPin(lnglat, lang, hospital).then((res) => ({
      status: res.status === "ok" ? "complete" : "error",
      name: res.name || "",
    }))).then((res) => ({
      status: res.status === "complete" && res.name ? "ok" : "error",
      name: res.name || "",
    }));
  }
  function namedHospitalPoi(pois, hospital) {
    const want = String((hospital && hospital.name && (hospital.name["zh-CN"] || hospital.name["zh-HK"])) || "").replace(/[（）()]/g, "");
    const list = (pois || []).filter((poi) => poi && poi.name && !/停车|停車|停车场|停車場/.test(poi.name));
    const exact = list.find((poi) => {
      const name = String(poi.name).replace(/[（）()]/g, "");
      return name === want || name.indexOf(want) !== -1 || want.indexOf(name) !== -1;
    });
    return exact || list[0] || null;
  }
  function confirmPlaceText(item, kind) {
    if (!item) return "";
    if (state.lang === "en") return item[kind + "En"] || item[kind + "Zh"] || "";
    if (state.lang === "zh-HK") return E.toHK(item[kind + "Zh"] || item[kind + "En"] || "");
    return item[kind + "Zh"] || item[kind + "En"] || "";
  }
  function routeEndGap(path, hospital) {
    if (!path || !path.length || !hospital || !hospital.lnglat) return null;
    return Math.round(E.haversineMeters(path[path.length - 1], hospital.lnglat));
  }
  function namedRouteNote(path, item) {
    if (!path || !path.length || !item || !item.searchLnglat) return "";
    const gap = Math.round(E.haversineMeters(path[path.length - 1], item.searchLnglat));
    return " " + t("confirmRouteNamed", { m: gap });
  }
  function renderPlaceConfirm() {
    const originEl = $("confirm-origin");
    const hospitalEl = $("confirm-hospital");
    const searchEl = $("confirm-search");
    const matchEl = $("confirm-match");
    const routeEl = $("confirm-route");
    if (!originEl || !hospitalEl || !searchEl || !matchEl || !routeEl) return;
    if (!tripIsCurrent() || state.placeConfirmBusy || !state.placeConfirm) {
      originEl.textContent = t("confirmOriginLooking");
      hospitalEl.textContent = t("confirmHospitalLooking");
      searchEl.textContent = t("confirmSearchLooking");
      matchEl.textContent = "";
      routeEl.textContent = t("confirmRouteLooking");
      return;
    }
    const item = state.placeConfirm;
    const originPlace = confirmPlaceText(item, "origin");
    const hospitalPlace = confirmPlaceText(item, "hospital");
    const searchPlaceName = confirmPlaceText(item, "search");
    const searchAddr = confirmPlaceText(item, "searchAddr");
    originEl.textContent = originPlace ? t("confirmOriginOk", { place: originPlace }) : t("confirmPlaceUnavailable");
    hospitalEl.textContent = hospitalPlace ? t("confirmHospitalOk", { place: hospitalPlace }) : t("confirmPlaceUnavailable");
    if (searchPlaceName && searchAddr && searchAddr !== searchPlaceName) {
      searchEl.textContent = t("confirmSearchAddr", { place: searchPlaceName, address: searchAddr });
    } else if (searchPlaceName) {
      searchEl.textContent = t("confirmSearchOk", { place: searchPlaceName });
    } else {
      searchEl.textContent = t("confirmSearchUnavailable");
    }
    if (item.pinSearchGap == null) matchEl.textContent = "";
    else if (item.pinSearchGap <= 400) matchEl.textContent = t("confirmMatchNear");
    else matchEl.textContent = t("confirmMatchFar", { m: item.pinSearchGap });
    const origin = committedOrigin();
    const hospital = committedHospital();
    const parsed = state.trip ? state.trip.parsed : state.parsed;
    const drive = currentDrive();
    const taxi = tripUsesTaxi(parsed, state.trip ? state.trip.resistance : state.resistance);
    let path = null;
    let line = "";
    if (taxi && drive && drive.status === "complete" && drive.path && drive.path.length > 1) {
      path = drive.path;
      const gap = routeEndGap(drive.path, hospital);
      const km = (Number(drive.distance) / 1000);
      const kmText = isNaN(km) ? "—" : (Math.round(km * 10) / 10);
      if (gap == null) line = t("confirmRouteUnavailable");
      else if (gap > 1200) line = t("confirmRouteFar", { m: gap });
      else line = t("confirmRouteDrive", { km: kmText, min: drive.minutes, m: gap });
    } else if (parsed && !parsed.estimated && parsed.path && parsed.path.length > 1) {
      path = parsed.path;
      const gap = routeEndGap(parsed.path, hospital);
      if (gap == null) line = t("confirmRouteUnavailable");
      else if (gap > 1200) line = t("confirmRouteFar", { m: gap });
      else line = t("confirmRouteLive", { m: gap });
    } else if (origin && hospital && drive && drive.status === "complete" && drive.path && drive.path.length > 1) {
      path = drive.path;
      const gap = routeEndGap(drive.path, hospital);
      const km = (Number(drive.distance) / 1000);
      const kmText = isNaN(km) ? "—" : (Math.round(km * 10) / 10);
      if (gap == null) line = t("confirmRouteUnavailable");
      else if (gap > 1200) line = t("confirmRouteFar", { m: gap });
      else line = t("confirmRouteDrive", { km: kmText, min: drive.minutes, m: gap });
    } else {
      line = t("confirmRouteUnavailable");
    }
    routeEl.textContent = line + (path ? namedRouteNote(path, item) : "");
  }
  async function confirmTripPlaces(origin, hospital) {
    if (!origin || !hospital) return;
    if (state.placeConfirm && state.placeConfirm.originId === origin.id && state.placeConfirm.hospitalId === hospital.id && state.placeConfirm.status === "ok") {
      renderPlaceConfirm();
      return;
    }
    state.placeConfirmBusy = true;
    state.placeConfirm = { originId: origin.id, hospitalId: hospital.id, status: "pending" };
    renderPlaceConfirm();
    const ready = await waitForAmap();
    if (!ready || state.originId !== origin.id || state.hospitalId !== hospital.id) {
      state.placeConfirmBusy = false;
      renderPlaceConfirm();
      return;
    }
    const originZh = await searchPlace(origin.lnglat, "zh-CN");
    const originEn = await searchPlace(origin.lnglat, "en");
    const hospitalZh = await searchHospitalPin(hospital.lnglat, "zh-CN", hospital);
    const hospitalEn = await searchHospitalPin(hospital.lnglat, "en", hospital);
    const search = await searchKeyword(hospital.name["zh-CN"] || hospital.name["zh-HK"], hospital.city);
    const hit = namedHospitalPoi(search.pois, hospital);
    if (state.originId !== origin.id || state.hospitalId !== hospital.id) {
      state.placeConfirmBusy = false;
      return;
    }
    const pinSearchGap = hit && hit.lnglat ? Math.round(E.haversineMeters(hospital.lnglat, hit.lnglat)) : null;
    const pinOnNamedHospital = hit && hit.name && pinSearchGap != null && pinSearchGap <= 80;
    const hospitalZhName = pinOnNamedHospital && !hospitalCampusName(String(hospitalZh.name || "").split(" · ")[0], hospital) ? hit.name : hospitalZh.name;
    const hospitalEnName = pinOnNamedHospital && !hospitalCampusName(String(hospitalEn.name || "").split(" · ")[0], hospital) ? hit.name : hospitalEn.name;
    state.placeConfirm = {
      originId: origin.id,
      hospitalId: hospital.id,
      originZh: originZh.status === "ok" ? originZh.name : "",
      originEn: originEn.status === "ok" ? originEn.name : "",
      hospitalZh: hospitalZhName || "",
      hospitalEn: hospitalEnName || "",
      searchZh: (hit && hit.name) || "",
      searchEn: (hit && hit.name) || "",
      searchAddrZh: (hit && hit.address) || "",
      searchAddrEn: (hit && hit.address) || "",
      searchLnglat: hit && hit.lnglat ? hit.lnglat : null,
      pinSearchGap: pinSearchGap,
      status: "ok",
    };
    state.placeConfirmBusy = false;
    renderPlaceConfirm();
  }

  function tripUsesTaxi(parsed, resistance) {
    if (!parsed) return false;
    if (state.tough) return true;
    if (parsed.reachesHospital === false) return true;
    if ((Number(parsed.totalMinutes) || 0) > 90) return true;
    if (resistance && resistance.total > 60) return true;
    if (state.preferFast) {
      const drive = currentDrive();
      if (drive && Number(drive.minutes) && Number(drive.minutes) < Number(parsed.totalMinutes || 0)) return true;
    }
    return false;
  }
  function tripPath(origin, hospital, parsed, driving) {
    if (tripUsesTaxi(parsed, state.trip ? state.trip.resistance : state.resistance) && driving && driving.path && driving.path.length > 1) {
      return driving.path;
    }
    if (parsed && parsed.path && parsed.path.length > 1) return parsed.path;
    return origin && hospital ? [origin.lnglat, hospital.lnglat] : [];
  }
  function paintRoute(map, origin, hospital, parsed) {
    if (!map) return;
    try {
      map.clearMap();
      const driving = (state.trip && state.trip.driving) || state.driving;
      const path = tripPath(origin, hospital, parsed, driving);
      if (path.length > 1) {
        map.add(new AMap.Polyline({
          path: path,
          strokeColor: "#0f6e6b",
          strokeWeight: map === state.phoneMap ? 8 : 6,
          strokeOpacity: 0.95,
          zIndex: 120,
        }));
      }
      const originMarker = new AMap.Marker({ position: origin.lnglat, title: loc(origin.name) });
      const hospitalMarker = new AMap.Marker({ position: hospital.lnglat, title: loc(hospital.name) });
      if (state.lang === "en") {
        originMarker.setLabel({ content: loc(origin.name), direction: "top" });
        hospitalMarker.setLabel({ content: loc(hospital.name), direction: "top" });
      }
      map.add([originMarker, hospitalMarker]);
      addCheckinMarker(map);
      fitMap(map);
      setTimeout(() => fitMap(map), 180);
    } catch (e) {
      plainLog(t("mapTitle"), t("offlineRoute"));
    }
  }

  function drawRoute(origin, hospital, parsed) {
    paintRoute(state.routeMap, origin, hospital, parsed);
    if (state.role === "elder") {
      initPhoneMap();
      paintRoute(state.phoneMap, origin, hospital, parsed);
    }
  }

  function selectedPayments() {
    const checked = ["hk_voucher", "gd_medicare"].filter((k) => $("pay-" + k) && $("pay-" + k).checked);
    if (state.payments.indexOf("commercial_direct") !== -1 && checked.indexOf("commercial_direct") === -1) {
      checked.push("commercial_direct");
    }
    return checked;
  }

  function resistanceOf(origin, parsed) {
    return E.computeSpatialResistance({
      walkMeters: parsed.walkMeters,
      transferCount: parsed.transferCount,
      totalMinutes: parsed.totalMinutes,
      hubComplexity: origin.hubComplexity,
      bufferCount: state.bufferCount,
      returnMode: state.returnMode,
      toughWeather: state.tough,
      outdoorPort: origin.hasOutdoorSquare,
      hasBus: parsed.hasBus,
    });
  }

  async function resolveRoute(origin, hospital) {
    let parsed = E.fallbackRouteEstimate(origin, hospital);
    if (state.amapReady) {
      const tr = await searchTransfer(origin, hospital);
      if (tr.status === "complete" && tr.parsed && (tr.parsed.path.length || tr.parsed.steps.length)) parsed = tr.parsed;
      else {
        const wk = await searchWalking(origin, hospital);
        if (wk.status === "complete" && wk.parsed) parsed = wk.parsed;
      }
    }
    return parsed;
  }

  async function loadLandmarks(origin, hospital, parsed) {
    state.landmarks = [];
    if (!state.amapReady) return;
    const points = [origin.lnglat, hospital.lnglat];
    for (const pt of points) {
      const r = await searchNear("便利店", pt, 200, hospital.city);
      state.landmarks = state.landmarks.concat(r.pois || []);
    }
    if ((!parsed.rawWalkSteps || !parsed.rawWalkSteps.length) && state.landmarks.length === 0) {
      const r = await searchNear("地铁站", hospital.lnglat, 200, hospital.city);
      state.landmarks = state.landmarks.concat(r.pois || []);
    }
  }

  async function loadAmenities(hospital) {
    const amenity = { pharmacy: 0, park: 0, food: 0, hotel: 0 };
    const pois = [];
    if (state.amapReady) {
      const pairs = [["藥房", "pharmacy"], ["公園", "park"], ["餐飲", "food"], ["酒店", "hotel"]];
      for (const pair of pairs) {
        const r = await searchNear(pair[0], hospital.lnglat, 1000, hospital.city);
        amenity[pair[1]] = r.count || 0;
        (r.pois || []).forEach((poi) => pois.push({ name: poi.name, lnglat: poi.lnglat, kind: pair[1] }));
      }
    }
    state.amenities = amenity;
    state.amenityPois = pois;
    state.bufferCount = amenity.pharmacy + amenity.park;
    if ($("cnt-pharmacy")) $("cnt-pharmacy").textContent = String(amenity.pharmacy);
    if ($("cnt-park")) $("cnt-park").textContent = String(amenity.park);
    if ($("cnt-food")) $("cnt-food").textContent = String(amenity.food);
    if ($("cnt-hotel")) $("cnt-hotel").textContent = String(amenity.hotel);
    renderAmenityChips();
    plainLog(t("lookupCallNear"), t("tagLive"));
  }
  function renderAmenityChips() {
    if (!$("poi-chips")) return;
    const kindLabel = { pharmacy: t("pharmacy"), park: t("park"), food: t("food"), hotel: t("hotel") };
    const mixed = [];
    ["pharmacy", "park", "food", "hotel"].forEach((kind) => {
      (state.amenityPois || []).filter((p) => p.kind === kind).slice(0, 3).forEach((p) => mixed.push(p));
    });
    const shown = mixed.length ? mixed : (state.amenityPois || []).slice(0, 10);
    $("poi-chips").innerHTML = shown.map((p) => {
      let name = state.lang === "en" ? E.displayPlaceName(p.name, "en") : p.name;
      if (state.lang === "en" && (!name || name === "Nearby place")) name = kindLabel[p.kind] || "Nearby place";
      return '<span class="chip">' + escapeHtml(name) + "</span>";
    }).join("");
  }

  function renderControls() {
    $("sel-origin").innerHTML = DATA.origins
      .map((o) => '<option value="' + o.id + '">' + escapeHtml(loc(o.name)) + "</option>")
      .join("");
    $("sel-origin").value = state.originId;
    ["hk_voucher", "gd_medicare"].forEach((k) => {
      if ($("pay-" + k)) $("pay-" + k).checked = state.payments.indexOf(k) !== -1;
    });
    document.querySelectorAll("#spec-row .chip").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-spec") === state.specialty);
    });
    const currentHospitalId = state.hospitalId;
    const hospitals = DATA.hospitals.filter((h) => {
      const spec = (h.specialties || []).indexOf(state.specialty) !== -1;
      return h.id === currentHospitalId || spec;
    }).sort((a, b) => {
      const fitA = hospitalFits(a) ? 0 : 1;
      const fitB = hospitalFits(b) ? 0 : 1;
      return Number(b.id === currentHospitalId) - Number(a.id === currentHospitalId) || fitA - fitB;
    });
    $("hospital-list").innerHTML = hospitals
      .map((h) => {
        const specOk = (h.specialties || []).indexOf(state.specialty) !== -1;
        const payOk = E.hospitalMatchesPayments(h, state.payments);
        const mark = !specOk ? t("markSpec") : !payOk ? t("markPay") : "";
        return (
          '<div class="hosp-item' + (h.id === currentHospitalId ? " active" : "") + '" data-hid="' + h.id + '">' +
          "<b>" + escapeHtml(loc(h.name)) + "</b>" +
          (mark ? '<div class="note">' + escapeHtml(mark) + "</div>" : "") +
          "</div>"
        );
      })
      .join("");
    $("compliance-banner").classList.toggle("hidden", !(state.payments.indexOf("hk_voucher") !== -1 && state.payments.indexOf("gd_medicare") !== -1));
    if ($("tog-rain")) $("tog-rain").checked = state.simulateTough;
    renderHospitalFit();
  }

  function renderResistance() {
    const res = state.resistance;
    if (!res || !$("resist-score")) return;
    $("resist-score").textContent = String(res.total);
    const level = res.band === "high" ? t("levelHigh") : res.band === "medium" ? t("levelMid") : t("levelLow");
    $("resist-level").textContent = level;
    $("resist-level").className = "pill" + (res.band === "high" ? " high" : res.band === "medium" ? " mid" : "");
    let note = "";
    const parsedNow = state.trip ? state.trip.parsed : state.parsed;
    if (res.total > 60 || tripUsesTaxi(parsedNow, res)) note = t("taxiSuggest");
    if ((res.total > 60 || tripUsesTaxi(parsedNow, res)) && state.specialty === "tcm") note += " " + t("tcmSuggest");
    if (state.tough) note += " " + t("toughTaxi");
    $("resist-note").textContent = note;
    const parsed = state.parsed || {};
    $("mode-badge").textContent = tripUsesTaxi(parsed, res) ? t("taxiSuggest") : parsed.hasBus ? t("busWarn") : parsed.metroOnly ? t("metroOnly") : "";
    const rows = [
      [t("walkLoad"), res.walkLoad, 100],
      [t("transferLoad"), res.transferLoad, 100],
      [t("timeLoad"), res.timeLoad, 100],
      [t("hubLoad"), res.hubLoad, 100],
      [t("bufferCut"), res.bufferCut, 15],
    ];
    $("resist-bars").innerHTML = rows
      .map((r) => '<div class="bar-row"><span>' + r[0] + '</span><div class="bar"><span style="width:' + Math.min(100, (r[1] / r[2]) * 100) + '%"></span></div><span>' + r[1] + "</span></div>")
      .join("");
  }

  function lineLabel(ln) {
    if (!ln) return "";
    if (state.lang === "en") return ln.labelEN || ln.label;
    if (state.lang === "zh-CN") return ln.labelCN || ln.label;
    return ln.label;
  }
  function linePills(parsed) {
    if (parsed && parsed.hasBus) return '<span class="note">' + escapeHtml(t("badgeBus")) + "</span>";
    const legs = ((parsed && parsed.lineLegs) || []).filter((ln) => ln && (ln.number || ln.bus));
    const show = legs.length ? legs : (parsed && parsed.lineLegs) || [];
    return show
      .map((ln) => '<span class="line-pill" style="background:' + ln.color + '">' + escapeHtml(lineLabel(ln)) + "</span>")
      .join("");
  }

  function renderRank() {
    if (!$("rank-board")) return;
    $("rank-board").innerHTML = state.rankRows
      .map((row, i) => {
        const badge = row.parsed.hasBus ? t("badgeBus") : i === 0 ? t("badgeBest") : (row.hospital.avgWaitMins || 99) <= 25 ? t("badgeFast") : "";
        const ins = (row.hospital.hkInsuranceNetworks || []).length ? t("insuranceBadge") + " · " + t("tagDemo") : "";
        return (
          '<div class="rank-row' + (row.hospital.id === ((state.trip && state.trip.hospitalId) || state.hospitalId) ? " active" : "") + '" data-hid="' + row.hospital.id + '">' +
          "<b>" + (badge ? badge + " · " : "") + escapeHtml(loc(row.hospital.name)) + "</b> " + (ins ? '<span class="pill">' + ins + "</span>" : "") +
          "<div>" + linePills(row.parsed) + "</div>" +
          "<div class='note'><span class='tag live'>" + t("tagLive") + "</span> " + row.parsed.totalMinutes + t("minutes") + " · <span class='tag demo'>" + t("tagDemo") + "</span> " + t("waitDemo") + " " + (row.hospital.avgWaitMins || "—") + t("minutes") + " · " + t("doorToDoor") + " " + row.door + t("minutes") + " · " + row.res.total + "</div>" +
          '<div class="mini"><span style="width:' + row.res.total + '%"></span></div></div>'
        );
      })
      .join("");
  }

  function renderPorts() {
    if (!$("port-board")) return;
    $("port-board").innerHTML = state.portRows
      .map((row) => '<div class="port-row"><b>' + escapeHtml(loc(row.origin.name)) + "</b> · " + row.parsed.totalMinutes + t("minutes") + " · " + row.res.total + "</div>")
      .join("");
  }

  function renderBoard() {
    if (!$("rank-board") || !$("port-board")) return;
    const rank = state.board === "rank";
    $("rank-board").classList.toggle("hidden", !rank);
    $("port-board").classList.toggle("hidden", rank);
    $("board-title").textContent = rank ? t("rankTitle") : t("compareTitle");
    $("btn-board").textContent = rank ? t("switchCompare") : t("switchRank");
    renderRank();
    renderPorts();
  }

  function renderDiversion() {
    const origin = originById(state.originId);
    const ready = tripIsCurrent() && state.portRows.length && state.portCompareStatusKey === "portCompareReady";
    if (!ready || !origin) {
      state.divertOriginId = "";
      if ($("glance-this")) $("glance-this").textContent = origin ? loc(origin.name) : "—";
      if ($("glance-easy")) $("glance-easy").textContent = t("planningFare");
      if ($("glance-why")) $("glance-why").textContent = t("glancePending");
      if ($("btn-divert")) $("btn-divert").classList.add("hidden");
      return;
    }
    const easiest = state.portRows[0];
    const same = easiest.origin.id === origin.id;
    state.divertOriginId = same ? "" : easiest.origin.id;
    if ($("glance-this")) $("glance-this").textContent = loc(origin.name);
    if ($("glance-easy")) $("glance-easy").textContent = loc(easiest.origin.name);
    if ($("glance-why")) {
      $("glance-why").textContent = same
        ? t("glanceSame")
        : (!state.originTouched && origin.id === "futian_port"
          ? t("glanceDefault", { current: loc(origin.name), port: loc(easiest.origin.name) })
          : t("glanceDiffer", { current: loc(origin.name), port: loc(easiest.origin.name) }));
    }
    if ($("btn-divert")) $("btn-divert").classList.toggle("hidden", same);
  }

  function renderConclusion() {
    if (!$("conclusion-title")) return;
    if (!tripIsCurrent()) {
      showPendingSurfaces();
      renderHospitalFit();
      return;
    }
    const origin = committedOrigin();
    const hospital = committedHospital();
    const parsed = state.trip ? state.trip.parsed : state.parsed;
    const resistance = state.trip ? state.trip.resistance : state.resistance;
    const drive = currentDrive();
    const metro = parsed && origin && hospital ? E.estimateMetroFare(parsed, origin, hospital) : null;
    if (!origin || !hospital || !parsed || !metro || drive.taxiCost == null) {
      $("conclusion-title").textContent = t("conclusionPending");
      $("conclusion-port").textContent = origin ? loc(origin.name) : "—";
      $("conclusion-hospital").textContent = hospital ? loc(hospital.name) : "—";
      $("conclusion-mode").textContent = "—";
      $("conclusion-fare").textContent = "—";
      $("conclusion-why").textContent = "";
      $("conclusion-next").textContent = "";
      renderHospitalFit();
      return;
    }
    const taxi = tripUsesTaxi(parsed, resistance);
    $("conclusion-port").textContent = loc(origin.name);
    $("conclusion-hospital").textContent = loc(hospital.name);
    $("conclusion-mode").textContent = taxi ? t("conclusionTaxi") : t("conclusionMetro");
    $("conclusion-fare").textContent = taxi
      ? (drive.approx ? t("approx") + " " : "") + t("yuan") + drive.taxiCost + " · " + drive.minutes + t("minutesLong")
      : t("yuan") + metro.amount + " · " + parsed.totalMinutes + t("minutesLong");
    $("conclusion-title").textContent = t(taxi ? "conclusionTitleTaxi" : "conclusionTitleMetro", {
      port: loc(origin.name),
      hospital: loc(hospital.name),
    });
    const taxiFare = (drive.approx ? t("approx") + " " : "") + t("yuan") + drive.taxiCost;
    const why = [
      taxi
        ? t("conclusionWhyTaxiAlt", {
            metroFare: t("yuan") + metro.amount,
            metroMin: parsed.totalMinutes,
            taxiFare: taxiFare,
            taxiMin: drive.minutes,
          })
        : t("conclusionWhyMetroAlt", {
            taxiFare: taxiFare,
            taxiMin: drive.minutes,
            walk: parsed.walkMeters,
            transfers: parsed.transferCount || 0,
          }),
    ];
    if (state.tough) why.push(t("toughTaxi"));
    if (parsed.reachesHospital === false) why.push(t("conclusionNoReach"));
    if ((Number(parsed.totalMinutes) || 0) > 90) why.push(t("conclusionLong"));
    if (state.hospitalChangedFrom && state.hospitalChangedFrom !== hospital.id) {
      why.push(t("hospitalSwitched", { name: loc(hospital.name) }));
    }
    const problem = fitProblem(hospital);
    if (problem) {
      const need = problem.needs.join("、");
      why.push(problem.match
        ? t("mismatchLine", { hospital: loc(hospital.name), need: need, name: loc(problem.match.name) })
        : t("mismatchNone", { hospital: loc(hospital.name), need: need }));
    }
    $("conclusion-why").textContent = why.join(" ");
    const card = state.cards[0];
    $("conclusion-next").textContent = card ? t("conclusionNext") + " " + (card.action || "") : "";
    renderDiversion();
    renderHospitalFit();
  }

  function rebuildCards() {
    const origin = committedOrigin();
    const hospital = committedHospital();
    const parsed = state.trip ? state.trip.parsed : state.parsed;
    const landmarks = state.trip ? state.trip.landmarks : state.landmarks;
    const resistance = state.trip ? state.trip.resistance : state.resistance;
    if (parsed) parsed.transitUnsuitable = tripUsesTaxi(parsed, resistance);
    state.cards = E.buildElderCards(parsed, origin, hospital, landmarks, state.lang);
    if (state.trip) state.trip.cards = state.cards;
    if (state.cardIndex >= state.cards.length) state.cardIndex = 0;
    renderElder();
  }

  function renderRouteTarget() {
    const hospital = tripIsCurrent() ? committedHospital() : hospitalById(state.hospitalId);
    const origin = tripIsCurrent() ? committedOrigin() : originById(state.originId);
    if (!hospital || !origin) return;
    $("route-target").textContent = t("routingTo") + " " + loc(origin.name) + " → " + loc(hospital.name);
  }

  function renderElder() {
    if (!tripIsCurrent()) {
      showPendingSurfaces();
      return;
    }
    const cards = state.cards;
    const card = cards[state.cardIndex] || { icon: "⬆️", action: t("emptyStep"), landmark: "" };
    const hospital = committedHospital();
    const origin = committedOrigin();
    const parsed = state.trip ? state.trip.parsed : state.parsed;
    const driving = currentDrive();
    const resistance = state.trip ? state.trip.resistance : state.resistance;
    $("elder-progress").textContent = t("stepOf", { x: state.cardIndex + 1, y: Math.max(1, cards.length) });
    $("elder-dest").textContent = loc(hospital.name);
    $("elder-arrow").textContent = card.icon || "⬆️";
    if (card.line && card.line.color) {
      $("elder-arrow").innerHTML = '<span class="line-pill" style="background:' + card.line.color + ';font-size:28px;padding:8px 12px">' + escapeHtml(lineLabel(card.line)) + "</span>";
    }
    $("elder-action").textContent = card.action || t("emptyStep");
    $("elder-land").textContent = card.landmark || "";
    $("elder-sign").textContent = "";
    $("elder-sign").classList.add("hidden");
    $("elder-rain").classList.toggle("hidden", !state.tough);
    const metro = parsed && origin ? E.estimateMetroFare(parsed, origin, hospital) : { amount: "—", approx: true };
    $("elder-metro").textContent = t("metroBtn") + " " + t("yuan") + metro.amount;
    const hot = state.tough || state.returnMode || (parsed && parsed.hasBus) || (resistance && resistance.total > 60) || tripUsesTaxi(parsed, resistance);
    const taxiFare = (driving.approx ? t("approx") + " " : "") + t("yuan") + driving.taxiCost;
    $("elder-taxi").innerHTML = escapeHtml(t("taxiHelpFare", { fare: taxiFare })) + (hot ? '<span class="easier-tag"> · ' + escapeHtml(t("easier")) + "</span>" : "");
    $("elder-taxi").classList.toggle("hot", !!hot);
    renderTripFare();
    if ($("elder-route") && origin && hospital) $("elder-route").textContent = loc(origin.name) + " → " + loc(hospital.name);
    if (state.role === "elder" && origin && hospital && parsed) {
      initPhoneMap();
      paintRoute(state.phoneMap, origin, hospital, parsed);
    }
  }

  function snapshotTrip() {
    const origin = committedOrigin();
    const hospital = committedHospital();
    const parsed = state.trip ? state.trip.parsed : state.parsed;
    const drive = currentDrive();
    const resistance = state.trip ? state.trip.resistance : state.resistance;
    if (!origin || !hospital || !parsed || !resistance) return null;
    return {
      originId: origin.id,
      hospitalId: hospital.id,
      originName: loc(origin.name),
      hospitalName: loc(hospital.name),
      walkMeters: parsed.walkMeters,
      transferCount: parsed.transferCount || 0,
      taxiCost: drive.taxiCost,
      taxiMinutes: drive.minutes,
      transitMinutes: parsed.totalMinutes,
      minutes: tripUsesTaxi(parsed, resistance) && drive.minutes ? drive.minutes : parsed.totalMinutes,
      resistance: resistance.total,
      hubComplexity: origin.hubComplexity,
      outdoorPort: !!origin.hasOutdoorSquare,
      bufferCount: state.bufferCount,
      hasBus: !!parsed.hasBus,
      taxiTrip: tripUsesTaxi(parsed, resistance),
    };
  }
  function liveCompareSnap(snap) {
    if (!snap) return null;
    const origin = originById(snap.originId);
    const res = E.computeSpatialResistance({
      walkMeters: snap.walkMeters,
      transferCount: snap.transferCount,
      totalMinutes: snap.transitMinutes || snap.minutes,
      hubComplexity: snap.hubComplexity,
      bufferCount: snap.bufferCount || 0,
      returnMode: state.returnMode,
      toughWeather: state.tough,
      outdoorPort: !!(origin && origin.hasOutdoorSquare),
      hasBus: !!snap.hasBus,
    });
    const taxiTrip = tripUsesTaxi({ transitUnsuitable: false, reachesHospital: true, totalMinutes: snap.transitMinutes || snap.minutes }, res);
    return Object.assign({}, snap, {
      resistance: res.total,
      minutes: taxiTrip && snap.taxiMinutes ? snap.taxiMinutes : (snap.transitMinutes || snap.minutes),
      taxiTrip: taxiTrip,
    });
  }

  function compareCol(title, snap) {
    if (!snap) return "";
    const origin = originById(snap.originId);
    const hospital = hospitalById(snap.hospitalId);
    const route = (origin ? loc(origin.name) : snap.originName) + " → " + (hospital ? loc(hospital.name) : snap.hospitalName);
    return (
      '<div class="compare-col"><h3>' + escapeHtml(title) + "</h3><p class='note'>" + escapeHtml(route) + "</p><dl>" +
      "<dt>" + t("walkLabel") + "</dt><dd>" + snap.walkMeters + t("meters") + "</dd>" +
      "<dt>" + t("transferLabel") + "</dt><dd>" + (snap.transferCount || 0) + t("timesUnit") + "</dd>" +
      "<dt>" + t("fareLabel") + "</dt><dd>" + t("yuan") + snap.taxiCost + "</dd>" +
      "<dt>" + t("timeLabel") + "</dt><dd>" + snap.minutes + t("minutes") + "</dd>" +
      "<dt>" + t("hubFactor") + "</dt><dd>" + (snap.hubComplexity == null ? "—" : snap.hubComplexity) + "</dd>" +
      "<dt>" + t("outdoorFactor") + "</dt><dd>" + (state.tough && snap.outdoorPort ? t("outdoorYes") : t("outdoorNo")) + "</dd>" +
      "<dt>" + t("effortLabel") + "</dt><dd>" + snap.resistance + "</dd>" +
      "</dl></div>"
    );
  }

  function renderCompare() {
    const grid = $("compare-grid");
    if (!grid) return;
    const after = liveCompareSnap(snapshotTrip());
    const before = liveCompareSnap(state.compareBefore);
    if (!before || !after || before.hospitalId !== after.hospitalId) {
      grid.innerHTML = "";
      return;
    }
    grid.innerHTML = compareCol(t("compareBefore"), before) + compareCol(t("compareAfter"), after);
  }

  function renderLookup() {
    const list = $("lookup-steps");
    const note = $("lookup-note");
    if (!list || !note) return;
    const lookedUp = !!(state.lookupSteps && state.lookupSteps.length);
    note.textContent = lookedUp ? t("lookupIdle") : "";
    note.classList.toggle("hidden", !lookedUp);
    list.innerHTML = (state.lookupSteps || [])
      .map((step) => '<li class="done">' + escapeHtml(step) + "</li>")
      .join("");
  }

  function renderDemoSteps(id, keys, current) {
    const el = $(id);
    if (!el) return;
    el.innerHTML = keys
      .map((key, i) => '<li class="' + (i < current ? "done" : "") + '">' + escapeHtml(t(key)) + "</li>")
      .join("");
  }

  function renderDemos() {
    renderDemoSteps("fence-steps", ["fenceStep1", "fenceStep2", "fenceStep3"], state.fenceStep);
    renderDemoSteps("tcm-steps", ["tcmStep1", "tcmStep2", "tcmStep3"], state.tcmStep);
  }

  function voiceLooksMale(voice) {
    const name = String((voice && voice.name) || "");
    if (/female|woman|girl/i.test(name)) return false;
    return /\bmale\b|\bman\b|david|daniel|george|james|mark|richard|thomas|fred|\balex\b|ravi|microsoft david|google uk english male|aaron|arthur|bruce|gordon/i.test(name);
  }
  function voiceLooksFemale(voice) {
    const name = String((voice && voice.name) || "");
    return /female|woman|girl|samantha|karen|moira|fiona|victoria|zira|susan|hazel|serena|kate|linda|heather|salli|joanna|ivy|kimberly|kendra|amy|emma|olivia|google uk english female|microsoft zira|samantha|kathy|kathy|veena|tessa|fiona/i.test(name);
  }
  function pickEnglishVoice() {
    const voices = (window.speechSynthesis && window.speechSynthesis.getVoices()) || [];
    const english = voices.filter((v) => /^en([-_]|$)/i.test(v.lang || "") || /english/i.test(v.name || ""));
    const female = english.filter((v) => voiceLooksFemale(v) && !voiceLooksMale(v));
    if (female.length) {
      const young = female.find((v) => /samantha|karen|zira|google uk english female|salli|joanna|ivy|amy|emma/i.test(v.name || ""));
      return young || female[0];
    }
    return null;
  }
  function pickChineseVoice(lang) {
    const voices = (window.speechSynthesis && window.speechSynthesis.getVoices()) || [];
    const want = lang === "zh-CN" ? /zh[-_]?CN|cmn|chinese/i : /zh[-_]?HK|zh[-_]?TW|yue|cantonese/i;
    const matched = voices.filter((v) => want.test((v.lang || "") + " " + (v.name || "")));
    const female = matched.filter((v) => voiceLooksFemale(v) && !voiceLooksMale(v));
    return female[0] || matched[0] || null;
  }
  let speakSeq = 0;
  function speakText(text) {
    if (!text || !window.speechSynthesis) return;
    const seq = ++speakSeq;
    const speakNow = function () {
      if (seq !== speakSeq) return;
      window.speechSynthesis.cancel();
      const u = new SpeechSynthesisUtterance(text);
      u.lang = E.speechLang(state.lang);
      if (state.lang === "en") {
        const voice = pickEnglishVoice();
        if (voice && !voiceLooksMale(voice)) u.voice = voice;
        u.pitch = 1.15;
        u.rate = 1;
      } else {
        const voice = pickChineseVoice(state.lang);
        if (voice) u.voice = voice;
        u.pitch = 1.05;
        u.rate = 0.95;
      }
      window.speechSynthesis.speak(u);
    };
    const voices = window.speechSynthesis.getVoices() || [];
    if (!voices.length) {
      let spoken = false;
      const once = function () {
        if (spoken || seq !== speakSeq) return;
        spoken = true;
        speakNow();
      };
      window.speechSynthesis.addEventListener("voiceschanged", once, { once: true });
      setTimeout(once, 400);
      return;
    }
    speakNow();
  }
  function speakCard() {
    const card = state.cards[state.cardIndex];
    if (!card) return;
    speakText(card.speak || card.action);
  }

  function loadCheckin() {
    try {
      const raw = localStorage.getItem(CHECKIN_KEY);
      state.checkin = raw ? JSON.parse(raw) : null;
    } catch (e) {
      state.checkin = null;
    }
  }
  function saveCheckin(payload) {
    state.checkin = payload;
    try {
      localStorage.setItem(CHECKIN_KEY, JSON.stringify(payload));
    } catch (e) {}
    try {
      if (window.BroadcastChannel) {
        const ch = new BroadcastChannel("baycare.checkin");
        ch.postMessage(payload);
        ch.close();
      }
    } catch (e) {}
    renderCheckin();
  }
  function formatCheckinTime(iso) {
    if (!iso) return "";
    try {
      return new Date(iso).toLocaleString(state.lang === "en" ? "en-GB" : state.lang === "zh-CN" ? "zh-CN" : "zh-HK");
    } catch (e) {
      return iso;
    }
  }
  function checkinMapPoint(item) {
    if (!item) return null;
    if (item.amapLng != null && item.amapLat != null) return [Number(item.amapLng), Number(item.amapLat)];
    if (item.lng != null && item.lat != null) return [Number(item.lng), Number(item.lat)];
    return null;
  }
  function nearestTripGap(lnglat) {
    const origin = committedOrigin();
    const hospital = committedHospital();
    const parsed = state.trip ? state.trip.parsed : state.parsed;
    const drive = currentDrive();
    const points = [];
    if (origin && origin.lnglat) points.push(origin.lnglat);
    if (hospital && hospital.lnglat) points.push(hospital.lnglat);
    ((parsed && parsed.path) || []).forEach((pt) => points.push(pt));
    ((drive && drive.path) || []).forEach((pt) => points.push(pt));
    if (!points.length) return null;
    let best = Infinity;
    points.forEach((pt) => {
      const gap = E.haversineMeters(lnglat, pt);
      if (gap < best) best = gap;
    });
    return best;
  }
  function looksLikeCoordText(text) {
    return /^\s*-?\d+(\.\d+)?\s*,\s*-?\d+(\.\d+)?\s*$/.test(String(text || ""));
  }
  function readablePlaceFromRegeo(regeocode) {
    if (!regeocode) return "";
    const district = regeocode.addressComponent && (regeocode.addressComponent.district || regeocode.addressComponent.township || "");
    const aois = regeocode.aois || [];
    if (aois[0] && aois[0].name && !looksLikeCoordText(aois[0].name)) {
      return district && String(aois[0].name).indexOf(district) === -1 ? aois[0].name + " · " + district : aois[0].name;
    }
    const formatted = regeocode.formattedAddress || "";
    if (formatted && !looksLikeCoordText(formatted)) return formatted;
    const pois = (regeocode.pois || []).slice().sort((a, b) => Number(a.distance || 9999) - Number(b.distance || 9999));
    const nearest = pois[0];
    if (nearest && nearest.name && !looksLikeCoordText(nearest.name)) return nearest.name;
    return "";
  }
  function checkinPlaceText(item) {
    if (!item || item.status !== "ok") return "";
    if (state.checkinPlaceBusy || item.placeStatus === "pending") return t("checkinPlaceLooking");
    const named = state.lang === "en" ? (item.placeNameEn || item.placeNameZh) : item.placeNameZh;
    if (item.placeStatus === "ok" && named && !looksLikeCoordText(named)) return named;
    return t("checkinPlaceUnavailable");
  }
  function checkinSummary(item) {
    if (!item) return t("checkinNone");
    if (item.status === "denied") return t("checkinDenied");
    if (item.status === "unavailable") return t("checkinUnavailable");
    const bits = [];
    if (item.safe) bits.push(t("checkinSafeYes"));
    bits.push(t("checkinPlace") + " · " + checkinPlaceText(item));
    bits.push(t("checkinTime") + " · " + formatCheckinTime(item.at));
    const point = checkinMapPoint(item);
    if (point) {
      const gap = nearestTripGap(point);
      if (gap == null) bits.push(t("checkinTripUnknown"));
      else bits.push(gap <= 1200 ? t("checkinOnTrip") : t("checkinOffTrip"));
    }
    return bits.join(" · ");
  }
  function renderCheckin() {
    const item = state.checkin;
    const summary = checkinSummary(item);
    if ($("family-checkin-status")) $("family-checkin-status").textContent = summary;
    if ($("family-checkin-detail")) $("family-checkin-detail").textContent = t("checkinNeedPerm");
    if ($("elder-side-checkin")) $("elder-side-checkin").textContent = summary;
    if ($("elder-checkin-status")) {
      if (state.checkinBusy) $("elder-checkin-status").textContent = t("checkinWaiting");
      else if (!item) $("elder-checkin-status").textContent = t("checkinNeedPerm");
      else $("elder-checkin-status").textContent = summary;
    }
  }
  function addCheckinMarker(map) {
    const item = state.checkin;
    const point = checkinMapPoint(item);
    if (!map || !item || item.status !== "ok" || !point || !window.AMap) return;
    try {
      const label = checkinPlaceText(item);
      const marker = new AMap.Marker({
        position: point,
        title: t("checkinMarker") + " · " + label,
      });
      marker.setLabel({ content: t("checkinMarker") + " · " + label, direction: "top" });
      map.add(marker);
    } catch (e) {}
  }
  function refreshCheckinMaps() {
    const origin = state.routeOrigin || committedOrigin();
    const hospital = state.routeHospital || committedHospital();
    const parsed = state.trip ? state.trip.parsed : state.parsed;
    if (origin && hospital && parsed) drawRoute(origin, hospital, parsed);
  }
  function waitForAmap() {
    return new Promise((resolve) => {
      if (window.AMap && window.AMap.Map) return resolve(true);
      let n = 0;
      const timer = setInterval(() => {
        n += 1;
        if (window.AMap && window.AMap.Map) {
          clearInterval(timer);
          resolve(true);
        } else if (n > 40) {
          clearInterval(timer);
          resolve(false);
        }
      }, 150);
    });
  }
  function convertGpsToAmap(lng, lat) {
    return new Promise((resolve) => {
      const fallback = [Number(lng), Number(lat)];
      if (!window.AMap || typeof AMap.convertFrom !== "function") return resolve(fallback);
      const timer = setTimeout(() => resolve(fallback), 8000);
      try {
        AMap.convertFrom(fallback, "gps", (status, result) => {
          clearTimeout(timer);
          const loc = result && result.locations && result.locations[0];
          if (status === "complete" && result && result.info === "ok" && loc) {
            const outLng = typeof loc.getLng === "function" ? loc.getLng() : loc.lng;
            const outLat = typeof loc.getLat === "function" ? loc.getLat() : loc.lat;
            if (outLng != null && outLat != null) return resolve([Number(outLng), Number(outLat)]);
          }
          resolve(fallback);
        });
      } catch (e) {
        clearTimeout(timer);
        resolve(fallback);
      }
    });
  }
  function reverseGeocodePlace(lnglat, lang) {
    return pluginReady("Geocoder").then((ok) => {
      if (!ok) return { status: "error", name: "" };
      return new Promise((resolve) => {
        try {
          const geocoder = new AMap.Geocoder({
            radius: 1000,
            extensions: "all",
            lang: lang === "en" ? "en" : "zh_cn",
          });
          const timer = setTimeout(() => resolve({ status: "error", name: "" }), 8000);
          geocoder.getAddress(lnglat, (status, result) => {
            clearTimeout(timer);
            if (status === "complete" && result && result.regeocode) {
              const name = readablePlaceFromRegeo(result.regeocode);
              resolve({ status: name ? "ok" : "error", name: name });
            } else {
              resolve({ status: "error", name: "" });
            }
          });
        } catch (e) {
          resolve({ status: "error", name: "" });
        }
      });
    });
  }
  function hospitalNameHit(text, hospital) {
    const want = String((hospital && hospital.name && (hospital.name["zh-CN"] || hospital.name["zh-HK"])) || "").replace(/[（）()]/g, "");
    const name = String(text || "").replace(/[（）()]/g, "");
    if (!want || !name) return false;
    return name === want || name.indexOf(want) !== -1 || want.indexOf(name) !== -1;
  }
  function hospitalCampusName(text, hospital) {
    const want = String((hospital && hospital.name && (hospital.name["zh-CN"] || hospital.name["zh-HK"])) || "").replace(/[（）()]/g, "");
    const name = String(text || "").replace(/[（）()]/g, "");
    if (!want || !name || /停车|停車|停车场|停車場/.test(name)) return false;
    if (name === want) return true;
    if (want.indexOf(name) !== -1 && name.length >= 6) return true;
    if (name.indexOf(want) === 0 && name.length - want.length <= 2) return true;
    return false;
  }
  function withDistrict(name, district) {
    return district && String(name).indexOf(district) === -1 ? name + " · " + district : name;
  }
  function poiMetersFromPin(poi, lnglat) {
    if (!poi) return 9999;
    if (poi.distance != null && poi.distance !== "" && !isNaN(Number(poi.distance))) return Number(poi.distance);
    const loc = poi.location ? [Number(poi.location.lng != null ? poi.location.lng : poi.location[0]), Number(poi.location.lat != null ? poi.location.lat : poi.location[1])] : null;
    if (loc && lnglat && !isNaN(loc[0]) && !isNaN(loc[1])) return E.haversineMeters(lnglat, loc);
    return 9999;
  }
  function hospitalPinNameFromRegeo(regeocode, hospital, lnglat) {
    if (!regeocode) return "";
    const district = regeocode.addressComponent && (regeocode.addressComponent.district || regeocode.addressComponent.township || "");
    const pois = (regeocode.pois || []).slice().sort((a, b) => poiMetersFromPin(a, lnglat) - poiMetersFromPin(b, lnglat));
    const campusPoi = pois.find((poi) => poi && poi.name && poiMetersFromPin(poi, lnglat) <= 120 && hospitalCampusName(poi.name, hospital));
    if (campusPoi) return withDistrict(campusPoi.name, district);
    const aois = regeocode.aois || [];
    const campusAoi = aois.find((aoi) => aoi && aoi.name && hospitalCampusName(aoi.name, hospital));
    if (campusAoi) return withDistrict(campusAoi.name, district);
    const nearHospital = pois.find((poi) => poi && poi.name && poiMetersFromPin(poi, lnglat) <= 80 && hospitalNameHit(poi.name, hospital) && !/停车|停車/.test(poi.name));
    if (nearHospital) return withDistrict(nearHospital.name, district);
    if (aois[0] && aois[0].name && hospitalNameHit(aois[0].name, hospital)) return withDistrict(aois[0].name, district);
    return readablePlaceFromRegeo(regeocode);
  }
  function reverseGeocodeHospitalPin(lnglat, lang, hospital) {
    return pluginReady("Geocoder").then((ok) => {
      if (!ok) return { status: "error", name: "" };
      return new Promise((resolve) => {
        try {
          const geocoder = new AMap.Geocoder({
            radius: 1000,
            extensions: "all",
            lang: lang === "en" ? "en" : "zh_cn",
          });
          const timer = setTimeout(() => resolve({ status: "error", name: "" }), 8000);
          geocoder.getAddress(lnglat, (status, result) => {
            clearTimeout(timer);
            if (status === "complete" && result && result.regeocode) {
              const name = hospitalPinNameFromRegeo(result.regeocode, hospital, lnglat);
              resolve({ status: name ? "ok" : "error", name: name });
            } else {
              resolve({ status: "error", name: "" });
            }
          });
        } catch (e) {
          resolve({ status: "error", name: "" });
        }
      });
    });
  }
  async function fillCheckinPlace(payload) {
    if (!payload || payload.status !== "ok" || payload.lng == null || payload.lat == null) return payload;
    if (payload.placeStatus === "ok" && payload.placeNameZh) return payload;
    state.checkinPlaceBusy = true;
    payload.placeStatus = "pending";
    renderCheckin();
    const ready = await waitForAmap();
    if (!ready) {
      payload.placeStatus = "unavailable";
      payload.placeNameZh = "";
      payload.placeNameEn = "";
      state.checkinPlaceBusy = false;
      return payload;
    }
    const amapPoint = await convertGpsToAmap(payload.lng, payload.lat);
    payload.amapLng = amapPoint[0];
    payload.amapLat = amapPoint[1];
    const zh = await reverseGeocodePlace(amapPoint, "zh-CN");
    const en = await reverseGeocodePlace(amapPoint, "en");
    payload.placeNameZh = zh.status === "ok" ? zh.name : "";
    payload.placeNameEn = en.status === "ok" ? en.name : "";
    payload.placeStatus = payload.placeNameZh || payload.placeNameEn ? "ok" : "unavailable";
    state.checkinPlaceBusy = false;
    return payload;
  }
  async function ensureCheckinPlace() {
    const item = state.checkin;
    if (!item || item.status !== "ok") return;
    if (item.placeStatus === "ok" && (item.placeNameZh || item.placeNameEn)) return;
    if (state.checkinPlaceBusy) return;
    const filled = await fillCheckinPlace(Object.assign({}, item));
    saveCheckin(filled);
    refreshCheckinMaps();
  }
  function readElderLocation() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) {
        resolve({ status: "unavailable" });
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => {
          const coords = pos && pos.coords;
          if (!coords || coords.longitude == null || coords.latitude == null) {
            resolve({ status: "unavailable" });
            return;
          }
          resolve({
            status: "ok",
            lng: coords.longitude,
            lat: coords.latitude,
            accuracy: coords.accuracy,
          });
        },
        (err) => {
          if (err && err.code === 1) resolve({ status: "denied" });
          else resolve({ status: "unavailable" });
        },
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 }
      );
    });
  }
  async function shareElderCheckin(safe) {
    if (state.checkinBusy) return;
    state.checkinBusy = true;
    renderCheckin();
    const loc = await readElderLocation();
    state.checkinBusy = false;
    const payload = {
      at: new Date().toISOString(),
      status: loc.status,
      safe: !!safe,
      lng: loc.status === "ok" ? loc.lng : null,
      lat: loc.status === "ok" ? loc.lat : null,
      accuracy: loc.status === "ok" ? loc.accuracy : null,
      amapLng: null,
      amapLat: null,
      placeNameZh: "",
      placeNameEn: "",
      placeStatus: loc.status === "ok" ? "pending" : "",
    };
    saveCheckin(payload);
    if (loc.status === "ok") {
      toast(safe ? t("checkinSafeSent") : t("checkinShared"));
      const filled = await fillCheckinPlace(payload);
      saveCheckin(filled);
      refreshCheckinMaps();
    } else {
      toast(loc.status === "denied" ? t("checkinDenied") : t("checkinUnavailable"));
    }
  }

  async function buildBoards(origin, hospital, fresh) {
    const pays = state.payments;
    const hospitals = DATA.hospitals.filter((h) => E.hospitalMatchesPayments(h, pays));
    const rankRows = [];
    for (const h of hospitals) {
      const parsed = h.id === hospital.id && fresh && fresh.parsed ? fresh.parsed : await resolveRoute(origin, h);
      const res = resistanceOf(origin, parsed);
      const specHit = (h.specialties || []).indexOf(state.specialty) !== -1;
      rankRows.push({ hospital: h, parsed, res, door: parsed.totalMinutes, specHit });
    }
    rankRows.sort((a, b) => {
      const cityA = state.allowCrossCity || a.hospital.city === origin.city ? 1 : 0;
      const cityB = state.allowCrossCity || b.hospital.city === origin.city ? 1 : 0;
      return Number(b.specHit) - Number(a.specHit) || cityB - cityA || a.res.total - b.res.total || a.door - b.door;
    });
    state.rankRows = rankRows;
    const portRows = [];
    for (const id of DATA.comparePortIds) {
      const o = originById(id);
      const parsed = o.id === origin.id && fresh && fresh.parsed && !fresh.parsed.estimated ? fresh.parsed : await resolveRoute(o, hospital);
      const driveRes = o.id === origin.id && fresh && driveMatches(fresh.driving, o, hospital) ? { drive: fresh.driving } : await searchDriving(o, hospital);
      const drive = driveMatches(driveRes.drive, o, hospital) ? driveRes.drive : E.parseDrivingResult(null, o, hospital);
      const metro = E.estimateMetroFare(parsed, o, hospital);
      portRows.push({ origin: o, parsed, res: resistanceOf(o, parsed), drive: drive, metro: metro });
    }
    portRows.sort((a, b) => a.res.total - b.res.total || DATA.comparePortIds.indexOf(a.origin.id) - DATA.comparePortIds.indexOf(b.origin.id));
    state.portRows = portRows;
    state.portCompareRows = portRows.slice();
    state.portCompareStatusKey = portRows.length ? "portCompareReady" : "portCompareFailed";
  }

  function routeReachesHospital(parsed, hospital) {
    if (!parsed || parsed.estimated || !hospital || !parsed.path || !parsed.path.length) return false;
    const end = parsed.path[parsed.path.length - 1];
    return E.haversineMeters(end, hospital.lnglat) < 2500;
  }
  function adoptLiveTrip(origin, hospital) {
    const row = (state.portRows || []).find((item) => item.origin.id === origin.id);
    if (!row || !row.parsed || row.parsed.estimated) return false;
    const driving = driveMatches(row.drive, origin, hospital) ? row.drive : state.driving;
    const parsed = row.parsed;
    parsed.reachesHospital = routeReachesHospital(parsed, hospital);
    const resistance = resistanceOf(origin, parsed);
    parsed.transitUnsuitable = tripUsesTaxi(parsed, resistance);
    state.parsed = parsed;
    state.driving = driving;
    pinTripFare(driving, origin, hospital);
    state.resistance = resistance;
    state.routeOrigin = origin;
    state.routeHospital = hospital;
    state.trip = {
      originId: origin.id,
      hospitalId: hospital.id,
      parsed: parsed,
      driving: driving,
      resistance: resistance,
      landmarks: state.landmarks.slice(),
    };
    try {
      drawRoute(origin, hospital, parsed);
      rebuildCards();
      renderWeather();
      renderRouteTarget();
    } catch (e) {}
    return true;
  }

  function whenPlanIdle() {
    return new Promise((resolve) => {
      const tick = () => {
        if (!state.planning && !state.planQueued) resolve();
        else setTimeout(tick, 150);
      };
      tick();
    });
  }
  function waitForTrip(originId, hospitalId) {
    return new Promise((resolve) => {
      let n = 0;
      const tick = () => {
        const trip = state.trip;
        const ready = trip && trip.originId === originId && trip.hospitalId === hospitalId && !state.planning && !state.planQueued;
        if (ready || n > 400) resolve(ready);
        else {
          n += 1;
          setTimeout(tick, 150);
        }
      };
      tick();
    });
  }
  function syncOriginControl() {
    const originId = (state.trip && state.trip.originId) || state.originId;
    state.originId = originId;
    if ($("sel-origin")) $("sel-origin").value = originId;
    renderRouteTarget();
  }

  async function planRoute() {
    if (state.planning) {
      state.planQueued = true;
      $("route-status").textContent = t("planning");
      return;
    }
    state.planning = true;
    state.planQueued = false;
    if (!tripIsCurrent()) {
      markRouteDirty();
      showPendingSurfaces();
      renderPortCompare();
    }
    $("route-status").textContent = t("planning");
    $("fare-text").textContent = "—";
    const origin = originById(state.originId);
    const hospital = hospitalById(state.hospitalId);
    const stale = () => state.originId !== origin.id || state.hospitalId !== hospital.id;
    try {
      refreshTough();
      let parsed = await resolveRoute(origin, hospital);
      if (parsed.estimated || !routeReachesHospital(parsed, hospital)) {
        const retry = await searchTransfer(origin, hospital);
        if (retry.status === "complete" && retry.parsed && routeReachesHospital(retry.parsed, hospital)) parsed = retry.parsed;
      }
      parsed.reachesHospital = routeReachesHospital(parsed, hospital);
      const driveRes = await searchDriving(origin, hospital);
      const driving = driveMatches(driveRes.drive, origin, hospital) ? driveRes.drive : E.parseDrivingResult(null, origin, hospital);
      plainLog(t("lookupCallDrive"), driving && driving.status === "complete" ? t("tagLive") : t("approx"));
      if (stale()) {
        state.planQueued = true;
        return;
      }
      await loadLandmarks(origin, hospital, parsed);
      await loadAmenities(hospital);
      if (stale()) {
        state.planQueued = true;
        return;
      }
      await buildBoards(origin, hospital, { parsed: parsed, driving: driving });
      if (stale()) {
        state.planQueued = true;
        return;
      }
      if (state.preferEasiestPort && state.portRows[0] && state.portRows[0].origin.id !== origin.id) {
        state.originId = state.portRows[0].origin.id;
        state.preferEasiestPort = false;
        state.planQueued = true;
        renderControls();
        markRouteDirty();
        showPendingSurfaces();
        renderPortCompare();
        return;
      }
      state.preferTop = false;
      state.preferEasiestPort = false;
      state.parsed = parsed;
      state.driving = driving;
      pinTripFare(driving, origin, hospital);
      state.routeOrigin = origin;
      state.routeHospital = hospital;
      state.trip = {
        originId: origin.id,
        hospitalId: hospital.id,
        parsed: parsed,
        driving: driving,
        resistance: null,
        landmarks: state.landmarks.slice(),
      };
      const resistance = resistanceOf(origin, parsed);
      parsed.transitUnsuitable = tripUsesTaxi(parsed, resistance);
      state.resistance = resistance;
      state.trip.resistance = resistance;
      drawRoute(origin, hospital, parsed);
      renderResistance();
      renderWeather();
      renderRouteTarget();
      state.cardIndex = 0;
      rebuildCards();
      if ($("taxi-sheet") && !$("taxi-sheet").classList.contains("hidden")) openTaxiSheet();
      adoptLiveTrip(origin, hospital);
      renderBoard();
      renderConclusion();
      state.routeStatusKey = state.parsed && !state.parsed.estimated ? "liveRoute" : "offlineRoute";
      $("route-status").textContent = t(state.routeStatusKey);
      if (!state.aiText && $("ai-line")) $("ai-line").textContent = "";
      saveTripPrefs();
      if (state.pendingLookup) {
        const hospitalNow = committedHospital();
        const parsedNow = state.parsed;
        const driveNow = currentDrive();
        state.lookupSteps = state.pendingLookup.concat([
          t("lookupStepHospital", { name: loc(hospitalNow.name) }),
          t("lookupStepCalls", { calls: [t("lookupCallWeather"), t("lookupCallRoute"), t("lookupCallDrive"), t("lookupCallNear"), t("lookupCallPlace")].join("、") }),
          t("lookupStepResult", {
            detail: loc(hospitalNow.name) + " · " + (parsedNow ? parsedNow.walkMeters : "—") + t("meters") + " · " + (tripUsesTaxi(parsedNow, state.resistance) && driveNow.minutes ? driveNow.minutes : (parsedNow ? parsedNow.totalMinutes : "—")) + t("minutes") + " · " + t("yuan") + driveNow.taxiCost,
          }),
        ]);
        state.pendingLookup = null;
        renderLookup();
      }
      renderCompare();
      renderControls();
      renderFacilityCompare();
      renderPortCompare();
      syncOriginControl();
      renderConclusion();
      renderSentenceResult();
      confirmTripPlaces(origin, hospital);
    } catch (e) {
      plainLog(t("mapTitle"), t("offlineRoute"));
      const parsed = E.fallbackRouteEstimate(origin, hospital);
      const driving = E.parseDrivingResult(null, origin, hospital);
      state.parsed = parsed;
      state.driving = driving;
      pinTripFare(driving, origin, hospital);
      state.resistance = resistanceOf(origin, parsed);
      state.trip = { originId: origin.id, hospitalId: hospital.id, parsed: parsed, driving: driving, resistance: state.resistance, landmarks: [] };
      rebuildCards();
      renderRouteTarget();
      renderConclusion();
      state.routeStatusKey = "offlineRoute";
      $("route-status").textContent = t("offlineRoute");
      confirmTripPlaces(origin, hospital);
    } finally {
      state.planning = false;
      if (state.planQueued) {
        state.planQueued = false;
        planRoute();
      }
    }
  }

  function redrawFromCache() {
    applyStaticI18n();
    renderControls();
    renderResistance();
    renderWeather();
    renderBoard();
    renderDiversion();
    rebuildCards();
    renderConclusion();
    renderRouteTarget();
    renderCompare();
    renderFacilityCompare();
    renderPortCompare();
    renderSentenceResult();
    renderLookup();
    renderHospitalFit();
    renderDiversion();
    renderAmenityChips();
    renderCheckin();
    renderPlaceConfirm();
    if ($("taxi-sheet") && !$("taxi-sheet").classList.contains("hidden")) openTaxiSheet();
    if (state.routeStatusKey) $("route-status").textContent = t(state.routeStatusKey);
    setMapLang(state.routeMap);
    setMapLang(state.phoneMap);
    if (state.routeOrigin && state.routeHospital && state.parsed) drawRoute(state.routeOrigin, state.routeHospital, state.parsed);
    fitMap(state.role === "elder" ? state.phoneMap : state.routeMap);
  }

  function applyIntent(text) {
    const intent = E.parseIntent(text, DATA);
    state.lastIntent = intent;
    const before = snapshotTrip();
    if (intent.originId && before && intent.originId !== before.originId) state.compareBefore = before;
    if (intent.originId) {
      state.originId = intent.originId;
      state.originTouched = true;
    }
    if (intent.specialty) state.specialty = intent.specialty;
    if (intent.payments.length) {
      state.payments = intent.payments.filter((p) => p === "hk_voucher" || p === "gd_medicare" || p === "commercial_direct");
    }
    if (intent.rain || intent.soreLegs || intent.lessWalk) state.simulateTough = true;
    state.preferFast = !!intent.preferFast;
    state.preferEasiestPort = !!intent.easiestPort;
    state.hospitalLocked = false;
    const bits = [];
    if (intent.age) bits.push(String(intent.age));
    if (intent.specialty) bits.push(t({ tcm: "specTcm", chronic: "specChronic", rehab: "specRehab", dental: "specDental", general: "specGeneral" }[intent.specialty]));
    if (intent.payments.indexOf("hk_voucher") !== -1) bits.push(t("payVoucher"));
    if (intent.payments.indexOf("gd_medicare") !== -1) bits.push(t("payMedicare"));
    if (intent.payments.indexOf("commercial_direct") !== -1) bits.push(t("payInsurance"));
    if (intent.noBus) bits.push(t("noBusPref"));
    if (intent.rain) bits.push(t("weatherRain"));
    if (intent.lessWalk || intent.soreLegs) bits.push(t("simRain"));
    if (intent.easiestPort) bits.push(t("easiestPort"));
    if (intent.originId) bits.push(loc(originById(intent.originId).name));
    state.aiText = t("aiPrefix") + (bits.join(" · ") || text);
    state.sentenceText = text;
    if ($("ai-line")) $("ai-line").textContent = state.aiText;
    if ($("ai-input") && $("ai-input").value !== text) $("ai-input").value = text;
    if ($("sentence-input") && $("sentence-input").value !== text) $("sentence-input").value = text;
    if ($("sentence-parsed")) $("sentence-parsed").textContent = t("sentenceParsed") + (bits.join(" · ") || text);
    if ($("sentence-suggest")) $("sentence-suggest").textContent = t("planning");
    const specKey = { tcm: "specTcm", chronic: "specChronic", rehab: "specRehab", dental: "specDental", general: "specGeneral" }[intent.specialty];
    const payKey = { hk_voucher: "payVoucher", gd_medicare: "payMedicare", commercial_direct: "payInsurance" };
    const readDetail = [
      intent.originId ? loc(originById(intent.originId).name) : t("lookupNoPort"),
      specKey ? t(specKey) : "",
      intent.payments.map((p) => t(payKey[p] || p)).join("、"),
    ].filter(Boolean).join(" · ");
    state.pendingLookup = [t("lookupStepRead", { detail: readDetail || text })];
    state.lookupSteps = state.pendingLookup.slice();
    renderLookup();
    state.allowCrossCity = /廣州|广州|廣東省中醫|广东省中医|Guangzhou|Guangdong Provincial/i.test(text);
    const current = hospitalById(state.hospitalId);
    const hospitalStillFits = current && (!intent.specialty || (current.specialties || []).indexOf(state.specialty) !== -1) && E.hospitalMatchesPayments(current, state.payments);
    state.preferTop = false;
    state.hospitalChangedFrom = "";
    if (!hospitalStillFits) {
      const next = bestMatchingHospital();
      if (next) {
        state.hospitalChangedFrom = current ? current.id : "";
        state.hospitalId = next.id;
      }
    }
    renderControls();
    markRouteDirty();
    showPendingSurfaces();
    renderPortCompare();
    renderConclusion();
    planRoute();
  }

  function intentBits(intent) {
    if (!intent) return [];
    const bits = [];
    if (intent.age) bits.push(String(intent.age));
    if (intent.specialty) bits.push(t({ tcm: "specTcm", chronic: "specChronic", rehab: "specRehab", dental: "specDental", general: "specGeneral" }[intent.specialty]));
    if ((intent.payments || []).indexOf("hk_voucher") !== -1) bits.push(t("payVoucher"));
    if ((intent.payments || []).indexOf("gd_medicare") !== -1) bits.push(t("payMedicare"));
    if ((intent.payments || []).indexOf("commercial_direct") !== -1) bits.push(t("payInsurance"));
    if (intent.noBus) bits.push(t("noBusPref"));
    if (intent.rain) bits.push(t("weatherRain"));
    if (intent.lessWalk || intent.soreLegs) bits.push(t("simRain"));
    if (intent.easiestPort) bits.push(t("easiestPort"));
    if (intent.originId && originById(intent.originId)) bits.push(loc(originById(intent.originId).name));
    return bits;
  }

  function renderSentenceResult() {
    if (!$("sentence-parsed") || !state.sentenceText) return;
    const bits = intentBits(state.lastIntent);
    $("sentence-parsed").textContent = t("sentenceParsed") + (bits.join(" · ") || state.sentenceText);
    if (!tripIsCurrent()) {
      $("sentence-suggest").textContent = t("planning");
      return;
    }
    const origin = committedOrigin();
    const hospital = committedHospital();
    const parsed = state.trip ? state.trip.parsed : state.parsed;
    const resistance = state.trip ? state.trip.resistance : state.resistance;
    const drive = currentDrive();
    if (!origin || !hospital || !parsed) return;
    const taxi = tripUsesTaxi(parsed, resistance);
    const fare = taxi
      ? (drive.approx ? t("approx") + " " : "") + t("yuan") + drive.taxiCost
      : t("yuan") + E.estimateMetroFare(parsed, origin, hospital).amount;
    $("sentence-suggest").textContent =
      t("sentenceSuggest") +
      loc(origin.name) +
      " → " +
      loc(hospital.name) +
      " · " +
      (taxi ? t("conclusionTaxi") : t("conclusionMetro")) +
      " · " +
      fare;
  }

  function startVoice(inputId) {
    const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!Rec) {
      toast(t("sentenceSpeak"));
      return;
    }
    const rec = new Rec();
    rec.lang = E.speechLang(state.lang);
    rec.onresult = (ev) => {
      const text = ev.results[0][0].transcript;
      const input = $(inputId || "sentence-input") || $("ai-input");
      if (input) input.value = text;
      applyIntent(text);
    };
    rec.onerror = () => plainLog(t("sentenceSpeak"), t("offlineRoute"));
    rec.start();
  }

  function zoneColor(zone, ranked) {
    if (zone.diagnosis && zone.diagnosis.ocean === "red") return "#EF4444";
    const top = ranked[0] && ranked[0].id === zone.id;
    return top ? "#007AFF" : "#10B981";
  }

  function drawSandbox() {
    if (!state.sandboxMap || !state.rankedZones.length) return;
    try {
      state.sandboxMap.clearMap();
      state.rankedZones.forEach((z) => {
        const color = zoneColor(z, state.rankedZones);
        const circle = new AMap.Circle({ center: z.lnglat, radius: 3000, strokeColor: color, fillColor: color, fillOpacity: 0.18, strokeWeight: 2 });
        circle.on("click", () => focusZone(z.id, true));
        state.sandboxMap.add(circle);
        state.sandboxMap.add(new AMap.Marker({ position: z.lnglat, title: loc(z.name) }));
      });
      if (state.insureLayer) {
        DATA.hospitals.forEach((h) => {
          if ((h.hkInsuranceNetworks || []).length) state.sandboxMap.add(new AMap.Marker({ position: h.lnglat, title: loc(h.name) }));
        });
      }
      fitMap(state.sandboxMap);
    } catch (e) {
      log("sandbox draw failed");
    }
  }

  function renderChart() {
    const canvas = $("sandbox-chart");
    if (!canvas || !window.Chart) return;
    const labels = state.rankedZones.map((z) => loc(z.name));
    const scores = state.rankedZones.map((z) => z.score);
    const colors = state.rankedZones.map((z) => zoneColor(z, state.rankedZones));
    if (state.chart) {
      state.chart.data.labels = labels;
      state.chart.data.datasets[0].data = scores;
      state.chart.data.datasets[0].backgroundColor = colors;
      state.chart.update();
      return;
    }
    state.chart = new Chart(canvas, {
      type: "bar",
      data: { labels, datasets: [{ data: scores, backgroundColor: colors, barThickness: 22, borderRadius: 8 }] },
      options: { indexAxis: "y", responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { x: { min: 0, max: 100 } } },
    });
  }

  function renderBiz() {
    if (!$("w-low")) return;
    $("w-low-val").textContent = $("w-low").value;
    $("w-gap-val").textContent = $("w-gap").value;
    $("w-bonus-val").textContent = $("w-bonus").value;
    $("w-rent-val").textContent = $("w-rent").value;
    state.rankedZones = E.computeSandboxScores(
      DATA.sandboxZones,
      { lowResistance: $("w-low").value, serviceGap: $("w-gap").value, divertBonus: $("w-bonus").value, rentEfficiency: $("w-rent").value },
      state.scanByZone
    );
    const insureCount = DATA.hospitals.filter((h) => (h.hkInsuranceNetworks || []).length).length;
    const chronicCount = DATA.hospitals.filter((h) => (h.specialties || []).indexOf("chronic") !== -1 || (h.specialties || []).indexOf("tcm") !== -1).length;
    $("biz-kpis").innerHTML = [
      [t("kpiPilot"), chronicCount + "/6"],
      [t("kpiDivert"), state.rankedZones[0] ? state.rankedZones[0].score : "—"],
      [t("kpiInsure"), insureCount],
      [t("kpiAmenity"), state.amenities.pharmacy + state.amenities.park + state.amenities.food + state.amenities.hotel],
    ]
      .map((k) => '<div class="card"><div class="note">' + k[0] + "</div><b>" + k[1] + "</b></div>")
      .join("");
    $("biz-rank").innerHTML = state.rankedZones
      .map((z) => {
        return '<div class="rank-row' + (z.id === state.focusZoneId ? " active" : "") + '" data-zid="' + z.id + '"><b>#' + z.rank + " " + escapeHtml(loc(z.name)) + '</b><div><span class="tag demo">' + t("tagDemo") + "</span> " + z.score + "</div></div>";
      })
      .join("");
    $("insight-cards").innerHTML = state.rankedZones
      .slice(0, 3)
      .map((z) => {
        const d = z.diagnosis;
        return '<article class="card"><div class="note"><span class="tag demo">' + t("tagDemo") + "</span> " + escapeHtml(loc(d.label)) + "</div><b>" + escapeHtml(loc(z.name)) + "</b><p>" + escapeHtml(loc(d.text)) + "</p><p class='note'>" + t("hkGap") + "：" + escapeHtml(loc(d.hkGap)) + "</p></article>";
      })
      .join("");
    renderChart();
    drawSandbox();
    renderScan(state.focusZoneId);
  }

  function drivePortName(originId) {
    const origin = DATA.origins.find((o) => o.id === originId);
    if (!origin) return originId;
    const name = loc(origin.name);
    return name.replace(/北廣場|北广场| north plaza/i, "").trim() || name;
  }

  function countText(value) {
    if (value == null || value === "") return "—";
    const n = Number(value);
    if (!isNaN(n) && n >= (E.PLACE_SEARCH_CAP || 600)) return t("countCap", { n: E.PLACE_SEARCH_CAP || 600 });
    return String(value);
  }

  function renderFacilityCompare() {
    const table = $("facility-compare");
    if (!table) return;
    const head = "<thead><tr><th>" + t("originLabel") + "</th><th>" + t("hospitalsK") + "</th><th>" + t("tcmK") + "</th><th>" + t("pharmacy") + "</th><th>" + t("park") + "</th><th>" + t("hotel") + "</th></tr></thead>";
    const rows = state.facilityRows.length
      ? state.facilityRows
      : DATA.comparePortIds.map((id) => ({ originId: id }));
    const body = rows
      .map((row) => {
        const active = row.originId === state.originId;
        return (
          '<tr class="' + (active ? "active" : "") + '" data-origin="' + row.originId + '"><td>' + escapeHtml(drivePortName(row.originId)) + "</td><td>" +
          countText(row.hospital) + "</td><td>" + countText(row.tcm) + "</td><td>" + countText(row.pharmacy) + "</td><td>" + countText(row.park) + "</td><td>" + countText(row.hotel) + "</td></tr>"
        );
      })
      .join("");
    table.innerHTML = head + "<tbody>" + body + "</tbody>";
    if ($("facility-status")) $("facility-status").textContent = t(state.facilityStatusKey || "facilityLoading");
  }

  function renderPortCompare() {
    const table = $("port-compare");
    if (!table) return;
    const hospital = tripIsCurrent() ? committedHospital() : hospitalById(state.hospitalId);
    if ($("port-compare-target") && hospital) {
      $("port-compare-target").textContent = loc(hospital.name);
    }
    if (!tripIsCurrent()) {
      table.innerHTML = "";
      if ($("port-compare-status")) $("port-compare-status").textContent = t("portCompareLoading");
      if ($("port-compare-note")) $("port-compare-note").textContent = "";
      return;
    }
    const rows = (state.portCompareRows.length ? state.portCompareRows : state.portRows).slice().sort((a, b) => {
      return DATA.comparePortIds.indexOf(a.origin.id) - DATA.comparePortIds.indexOf(b.origin.id);
    });
    const easiestId = (state.portRows[0] && state.portRows[0].origin.id) || "";
    const head =
      "<thead><tr><th>" + t("originLabel") + "</th><th>" + t("timeLabel") + "</th><th>" + t("metroFare") + "</th><th>" + t("walkLabel") + "</th><th>" + t("transferLabel") + "</th><th>" + t("taxiFare") + "</th></tr></thead>";
    const body = rows
      .map((row) => {
        const active = row.origin.id === ((state.trip && state.trip.originId) || state.originId);
        const metroMin = row.parsed && row.parsed.totalMinutes != null ? row.parsed.totalMinutes + t("minutes") : "—";
        const metroFare = row.metro && row.metro.amount != null ? t("yuan") + row.metro.amount : "—";
        const walk = row.parsed && row.parsed.walkMeters != null ? row.parsed.walkMeters + t("meters") : "—";
        const transfers = row.parsed ? transferText(row.parsed.transferCount || 0) : "—";
        const taxi = row.drive && row.drive.taxiCost != null ? (row.drive.approx ? t("approx") + " " : "") + t("yuan") + row.drive.taxiCost : "—";
        const badge = row.origin.id === easiestId ? '<span class="easiest-badge">' + escapeHtml(t("easiestPort")) + "</span>" : "";
        return (
          '<tr class="' + (active ? "active" : "") + '"><td>' + escapeHtml(drivePortName(row.origin.id)) + badge + "</td><td>" +
          escapeHtml(metroMin) + "</td><td>" + escapeHtml(metroFare) + "</td><td>" + escapeHtml(walk) + "</td><td>" +
          escapeHtml(transfers) + "</td><td>" + escapeHtml(taxi) + "</td></tr>"
        );
      })
      .join("");
    table.innerHTML = head + "<tbody>" + body + "</tbody>";
    if ($("port-compare-status")) $("port-compare-status").textContent = t(state.portCompareStatusKey || "portCompareLoading");
    if ($("port-compare-note")) {
      const origin = committedOrigin();
      const easiest = state.portRows[0];
      if (origin && easiest && state.portCompareStatusKey === "portCompareReady") {
        $("port-compare-note").textContent = easiest.origin.id === origin.id
          ? t("glanceSame")
          : (!state.originTouched && origin.id === "futian_port"
            ? t("glanceDefault", { current: loc(origin.name), port: loc(easiest.origin.name) })
            : t("glanceDiffer", { current: loc(origin.name), port: loc(easiest.origin.name) }));
      } else {
        $("port-compare-note").textContent = "";
      }
    }
  }

  async function loadFacilityCounts() {
    if (state.facilityLoading) return;
    state.facilityLoading = true;
    state.facilityStatusKey = "facilityLoading";
    renderFacilityCompare();
    const rows = [];
    try {
      for (const id of DATA.comparePortIds) {
        const origin = originById(id);
        const row = { originId: id, hospital: null, tcm: null, pharmacy: null, park: null, hotel: null };
        if (state.amapReady && origin) {
          for (const item of DATA.facilityKeywords || []) {
            const result = await searchNear(item.keyword, origin.lnglat, 3000, origin.city);
            row[item.key] = result.status === "complete" || result.status === "no_data" ? result.count || 0 : null;
          }
        }
        rows.push(row);
        state.facilityRows = rows.slice();
        renderFacilityCompare();
      }
      const any = rows.some((row) => row.hospital != null || row.tcm != null);
      state.facilityStatusKey = any ? "facilityReady" : "facilityFailed";
    } catch (e) {
      state.facilityStatusKey = "facilityFailed";
    }
    state.facilityLoading = false;
    renderFacilityCompare();
  }

  function renderScan(zoneId) {
    if (!$("scan-kpis")) return;
    const zone = DATA.sandboxZones.find((z) => z.id === zoneId);
    if (!zone) return;
    const d = zone.diagnosis;
    const banner = $("scan-banner");
    if (banner && d) {
      banner.className = "scan-banner " + (d.ocean === "red" ? "red" : d.ocean === "blue" ? "blue" : "teal");
      banner.textContent = t("tagDemo") + " · " + loc(d.label) + "：" + loc(d.text);
      banner.classList.remove("hidden");
    }
    if ($("scan-hint")) $("scan-hint").textContent = loc(zone.name) + " · " + t("tagSearch") + " · " + t("facilityScope");
  }

  function focusZone(id) {
    state.focusZoneId = id;
    renderBiz();
  }

  function setRole(role) {
    state.role = role;
    ["family", "elder"].forEach((r) => {
      if ($("role-" + r)) $("role-" + r).classList.toggle("hidden", r !== role);
    });
    document.querySelectorAll("#role-seg .seg-btn").forEach((btn) => btn.classList.toggle("active", btn.getAttribute("data-role") === role));
    setTimeout(() => {
      if (role === "family") {
        if (state.routeMap && state.routeMap.resize) state.routeMap.resize();
        fitMap(state.routeMap);
      } else {
        initPhoneMap();
        if (state.phoneMap && state.phoneMap.resize) state.phoneMap.resize();
        renderElder();
        fitMap(state.phoneMap);
        setTimeout(() => {
          if (state.phoneMap && state.phoneMap.resize) state.phoneMap.resize();
          renderElder();
          fitMap(state.phoneMap);
        }, 220);
      }
    }, 120);
  }

  function setLang(lang) {
    state.lang = lang;
    localStorage.setItem("baycare.lang", lang);
    redrawFromCache();
  }

  function openTaxiSheet() {
    if (!tripIsCurrent()) {
      toast(t("planningFare"));
      return;
    }
    const origin = committedOrigin();
    const hospital = committedHospital();
    const drive = currentDrive();
    $("taxi-sheet-body").innerHTML =
      "<div><b>" + t("pickup") + "</b> " + escapeHtml(loc(origin.pickupLandmark)) + "</div>" +
      "<div><b>" + t("destHospital") + "</b> " + escapeHtml(loc(hospital.name)) + "</div>" +
      "<div><b>" + t("fareEst") + "</b> " + (drive.approx ? t("approx") + " " : "") + t("yuan") + drive.taxiCost + "</div>";
    $("taxi-sheet").classList.remove("hidden");
  }

  function on(id, event, handler) {
    const el = $(id);
    if (el) el.addEventListener(event, handler);
  }

  function bind() {
    on("role-seg", "click", (ev) => {
      const btn = ev.target.closest("[data-role]");
      if (btn) setRole(btn.getAttribute("data-role"));
    });
    on("lang-switch", "click", (ev) => {
      const btn = ev.target.closest("[data-lang]");
      if (btn) setLang(btn.getAttribute("data-lang"));
    });
    on("elder-lang", "click", (ev) => {
      const btn = ev.target.closest("[data-lang]");
      if (btn) setLang(btn.getAttribute("data-lang"));
    });
    on("ai-chips", "click", (ev) => {
      const btn = ev.target.closest("[data-chip]");
      if (!btn) return;
      $("ai-input").value = t(btn.getAttribute("data-chip"));
      applyIntent($("ai-input").value);
    });
    on("sentence-chips", "click", (ev) => {
      const btn = ev.target.closest("[data-chip]");
      if (!btn) return;
      $("sentence-input").value = t(btn.getAttribute("data-chip"));
      applyIntent($("sentence-input").value);
    });
    on("btn-ai", "click", () => applyIntent($("ai-input").value));
    on("btn-sentence-go", "click", () => applyIntent($("sentence-input").value));
    on("sentence-input", "keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        applyIntent($("sentence-input").value);
      }
    });
    on("btn-voice", "click", () => startVoice("ai-input"));
    on("btn-sentence-voice", "click", () => startVoice("sentence-input"));
    on("tog-rain", "change", () => {
      state.simulateTough = $("tog-rain").checked;
      saveTripPrefs();
      refreshTough();
      if (state.parsed && tripIsCurrent()) {
        state.resistance = resistanceOf(originById(state.originId), state.parsed);
        if (state.trip) state.trip.resistance = state.resistance;
        renderResistance();
        rebuildCards();
        renderConclusion();
        renderWeather();
        if (state.routeOrigin && state.routeHospital) drawRoute(state.routeOrigin, state.routeHospital, state.parsed);
      }
    });
    on("sel-origin", "change", () => {
      const before = snapshotTrip();
      if (before && before.originId !== $("sel-origin").value) state.compareBefore = before;
      state.originId = $("sel-origin").value;
      state.originTouched = true;
      state.preferTop = false;
      state.hospitalLocked = true;
      state.allowCrossCity = false;
      state.hospitalChangedFrom = "";
      renderControls();
      markRouteDirty();
      showPendingSurfaces();
      renderPortCompare();
      renderConclusion();
      planRoute();
    });
    ["hk_voucher", "gd_medicare"].forEach((k) => {
      on("pay-" + k, "change", () => {
        state.payments = ["hk_voucher", "gd_medicare"].filter((k) => $("pay-" + k) && $("pay-" + k).checked);
        state.preferTop = false;
        state.hospitalLocked = true;
        state.hospitalChangedFrom = "";
        renderControls();
        renderConclusion();
        renderElder();
        saveTripPrefs();
      });
    });
    on("spec-row", "click", (ev) => {
      const btn = ev.target.closest("[data-spec]");
      if (!btn) return;
      state.specialty = btn.getAttribute("data-spec");
      state.hospitalLocked = false;
      state.allowCrossCity = false;
      state.preferTop = false;
      state.hospitalChangedFrom = "";
      renderControls();
      renderConclusion();
      renderElder();
      saveTripPrefs();
    });
    on("hospital-list", "click", (ev) => {
      const item = ev.target.closest("[data-hid]");
      if (!item) return;
      state.preferTop = false;
      state.hospitalLocked = true;
      state.hospitalChangedFrom = "";
      state.allowCrossCity = hospitalById(item.getAttribute("data-hid")).city === "廣州市";
      state.hospitalId = item.getAttribute("data-hid");
      renderControls();
      markRouteDirty();
      showPendingSurfaces();
      renderPortCompare();
      renderConclusion();
      planRoute();
    });
    on("btn-preview-elder", "click", () => setRole("elder"));
    on("btn-replan", "click", () => planRoute());
    on("btn-divert", "click", () => {
      if (!state.divertOriginId) return;
      const before = snapshotTrip();
      if (before) state.compareBefore = before;
      state.originId = state.divertOriginId;
      state.originTouched = true;
      state.preferTop = false;
      state.hospitalLocked = true;
      renderControls();
      markRouteDirty();
      showPendingSurfaces();
      renderPortCompare();
      renderConclusion();
      planRoute();
    });
    on("btn-use-match", "click", () => {
      if (!state.matchHospitalId) return;
      state.hospitalId = state.matchHospitalId;
      state.hospitalLocked = true;
      state.hospitalChangedFrom = "";
      state.allowCrossCity = hospitalById(state.hospitalId).city === "廣州市";
      renderControls();
      markRouteDirty();
      showPendingSurfaces();
      renderPortCompare();
      renderConclusion();
      planRoute();
    });
    on("btn-back-family", "click", () => setRole("family"));
    on("btn-family-taxi", "click", openTaxiSheet);
    on("elder-taxi", "click", openTaxiSheet);
    on("elder-metro", "click", () => toast($("elder-metro").textContent));
    on("btn-close-sheet", "click", () => $("taxi-sheet").classList.add("hidden"));
    on("btn-copy-coord", "click", async () => {
      const o = committedOrigin();
      const pickup = state.lang === "en" ? E.pickupLabel(o, "en") : o.pickupZh;
      const text = pickup + " " + o.lnglat.join(",");
      try { await navigator.clipboard.writeText(text); toast(t("copied")); } catch (e) { toast(text); }
    });
    on("btn-open-ride", "click", () => {
      const o = committedOrigin();
      const h = committedHospital();
      const url = "https://uri.amap.com/navigation?from=" + o.lnglat[0] + "," + o.lnglat[1] + "," + encodeURIComponent(o.pickupZh) + "&to=" + h.lnglat[0] + "," + h.lnglat[1] + "," + encodeURIComponent(h.name["zh-CN"]) + "&mode=car&callnative=1";
      window.open(url, "_blank");
    });
    on("elder-prev", "click", () => {
      state.cardIndex = Math.max(0, state.cardIndex - 1);
      renderElder();
    });
    on("elder-next", "click", () => {
      state.cardIndex = Math.min(state.cards.length - 1, state.cardIndex + 1);
      renderElder();
    });
    on("elder-speak", "click", speakCard);
    on("elder-share-loc", "click", () => shareElderCheckin(false));
    on("elder-safe", "click", () => shareElderCheckin(true));
    window.addEventListener("storage", (ev) => {
      if (ev.key === CHECKIN_KEY) {
        loadCheckin();
        renderCheckin();
        ensureCheckinPlace();
        refreshCheckinMaps();
      }
    });
    try {
      if (window.BroadcastChannel) {
        const checkinChannel = new BroadcastChannel("baycare.checkin");
        checkinChannel.onmessage = () => {
          loadCheckin();
          renderCheckin();
          ensureCheckinPlace();
          refreshCheckinMaps();
        };
      }
    } catch (e) {}
    on("btn-copy-elder", "click", async () => {
      const text = state.cards.map((c, i) => i + 1 + ". " + c.action + " " + c.landmark).join("\n");
      try { await navigator.clipboard.writeText(text); toast(t("copied")); } catch (e) { toast(t("copied")); }
    });
    on("btn-full", "click", () => {
      document.body.classList.toggle("elder-full");
      $("btn-full").textContent = document.body.classList.contains("elder-full") ? t("exitFull") : t("fullscreen");
    });
    window.addEventListener("error", () => plainLog(t("mapTitle"), t("offlineRoute")));
    window.addEventListener("unhandledrejection", () => plainLog(t("mapTitle"), t("offlineRoute")));
  }

  async function boot() {
    if (!DATA || !E || !I18N) return;
    loadTripPrefs();
    loadCheckin();
    applyStaticI18n();
    bind();
    renderCheckin();
    renderControls();
    renderLookup();
    renderFacilityCompare();
    renderPortCompare();
    renderPlaceConfirm();
    const ready = await new Promise((resolve) => {
      if (window.AMap && window.AMap.Map) return resolve(true);
      let n = 0;
      const timer = setInterval(() => {
        n += 1;
        if (window.AMap && window.AMap.Map) {
          clearInterval(timer);
          resolve(true);
        } else if (n > 40) {
          clearInterval(timer);
          resolve(false);
        }
      }, 150);
    });
    if (ready) initRouteMap();
    await loadWeather();
    renderFacilityCompare();
    renderPortCompare();
    await planRoute();
    await ensureCheckinPlace();
    refreshCheckinMaps();
    if (requestedView() === "elder") setRole("elder");
    loadFacilityCounts();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();

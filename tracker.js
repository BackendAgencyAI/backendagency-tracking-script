(function() {
    // 1. Haal de configuratie op via de BackendAgency namespace
    var config = window.BackendAgencyConfig || {};
    var measurementId = config.measurementId;
    var tenantId = config.tenantId;
    var serverBaseUrl = config.serverBaseUrl || 'https://api.backend-agency.com/';
    // Wat te doen op sites zonder (Google) Consent Mode: 'granted' (standaard, zoals voorheen) of 'denied'.
    var consentFallback = config.consentDefault === 'denied' ? 'denied' : 'granted';

    // Stop het script als de ID's ontbreken
    if (!measurementId || !tenantId) {
        console.warn('BackendAgency Tracker: Missing measurementId or tenantId');
        return;
    }

    // Niet twee keer laden: anders wordt dataLayer.push dubbel ingepakt en gaat elk event 2x weg.
    if (window.__backendAgencyTrackerLoaded) return;
    window.__backendAgencyTrackerLoaded = true;

    var isDebug = window.location.search.indexOf('gtm_debug=1') > -1;
    var sentObjects = [];
    var lastEventTime = Date.now();
    var isPaused = false;

    var COOKIE_CID = '_backendagency_cid';
    var COOKIE_SID = '_backendagency_sess_id';
    var COOKIE_SCT = '_backendagency_sess_count';
    var TWO_YEARS_MIN = 1051200;
    var COOKIE_OPPREF = '_backendagency_oppref';
    var THIRTY_DAYS_MIN = 43200;
    var COOKIE_ADCLICK = '_backendagency_adclick';
    var NINETY_DAYS_MIN = 129600;
    var AD_CLICK_KEYS = ['gclid', 'gbraid', 'wbraid'];
    // Klik-ID's van andere advertentieplatforms (Meta, Microsoft, TikTok, LinkedIn)
    var COOKIE_CLICKIDS = '_backendagency_clickids';
    var OTHER_CLICK_KEYS = ['fbclid', 'msclkid', 'ttclid', 'li_fat_id'];
    // Gehashte e-mail (SHA-256) voor het koppelen van bezoeken aan één klant
    var STORAGE_EMAIL_HASH = '_backendagency_eh';
    // Events waarop een bezoeker zich (mogelijk) bekendmaakt
    var IDENT_EVENTS = ['purchase', 'login', 'sign_up', 'generate_lead', 'form_submit', 'begin_checkout',
        'add_shipping_info', 'add_payment_info', 'newsletter_signup', 'contact'];

    // =====================================================================
    // HELPERS
    // =====================================================================

    // Zet een bedrag om naar een getal. Kan om met getallen en met strings zoals
    // "49.95", "49,95", "€ 1.234,56", "1,234.56" en "EUR 12,-".
    // Geeft null terug als er geen bruikbaar bedrag in zit.
    function parseAmount(n) {
        if (n === null || n === undefined || n === '') return null;
        if (typeof n === 'number') return isFinite(n) ? n : null;
        if (typeof n !== 'string') return null;

        var s = n.replace(/[^0-9,.\-]/g, '');      // valuta, spaties en tekst eruit
        s = s.replace(/[,.]-$/, '');                // "12,-" -> "12"
        if (!/[0-9]/.test(s)) return null;

        var lastComma = s.lastIndexOf(',');
        var lastDot = s.lastIndexOf('.');

        if (lastComma > -1 && lastDot > -1) {
            // Beide aanwezig: de laatste is het decimaalteken, de andere is duizendtal-scheiding
            if (lastComma > lastDot) s = s.replace(/\./g, '').replace(',', '.');
            else s = s.replace(/,/g, '');
        } else if (lastComma > -1) {
            // Alleen komma's: één komma = decimaal (NL), meerdere = duizendtallen
            s = (s.indexOf(',') === lastComma) ? s.replace(',', '.') : s.replace(/,/g, '');
        } else if (lastDot > -1 && s.indexOf('.') !== lastDot) {
            // Meerdere punten: duizendtal-scheiding ("1.234.567")
            s = s.replace(/\./g, '');
        }

        var num = parseFloat(s);
        return isNaN(num) ? null : num;
    }

    // Eerste waarde die echt gevuld is (0 telt wel mee, null/undefined/'' niet)
    function firstDefined() {
        for (var i = 0; i < arguments.length; i++) {
            var a = arguments[i];
            if (a !== null && a !== undefined && a !== '') return a;
        }
        return null;
    }

    function findKey(obj, key, depth) {
      depth = depth || 0;
      if (depth > 5) return null;
      if (!obj || typeof obj !== 'object') return null;
      if (typeof obj.nodeType !== 'undefined' || obj === window) return null;
      if (obj[key] !== undefined) return obj[key];

      for (var k in obj) {
        if (Object.prototype.hasOwnProperty.call(obj, k) && typeof obj[k] === 'object') {
          var found = findKey(obj[k], key, depth + 1);
          if (found !== null) return found;
        }
      }
      return null;
    }

    // Alleen echte getallen als numerieke parameter (epn.) versturen.
    // Strings met voorloopnul ("00123", "0612345678") of extreem lang blijven tekst.
    function isNumericValue(v) {
        if (typeof v === 'number') return isFinite(v);
        if (typeof v !== 'string') return false;
        return /^-?(0|[1-9][0-9]{0,14})(\.[0-9]+)?$/.test(v);
    }

    // --- PERSOONSGEGEVENS (PII) FILTER ---
    var PII_KEYS = [
        'email', 'mail', 'emailaddress', 'customeremail', 'useremail', 'billingemail',
        'phone', 'phonenumber', 'telephone', 'telefoon', 'telefoonnummer', 'tel', 'mobile', 'mobiel', 'mobilenumber',
        'firstname', 'lastname', 'fullname', 'voornaam', 'achternaam',
        'street', 'straat', 'address', 'adres', 'streetaddress', 'billingaddress', 'shippingaddress',
        'postcode', 'postalcode', 'zip', 'zipcode', 'password', 'wachtwoord', 'iban', 'bsn', 'ssn',
        'birthdate', 'dateofbirth', 'geboortedatum', 'dob', 'userdata', 'ip', 'ipaddress'
    ];
    var EMAIL_RE = /[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}/i;
    var EMAIL_RE_G = /[A-Z0-9._%+\-]+@[A-Z0-9.\-]+\.[A-Z]{2,}/gi;

    function isPiiKey(key) {
        var n = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
        return PII_KEYS.indexOf(n) > -1 || n.indexOf('email') > -1 || n.indexOf('phone') > -1 || n.indexOf('password') > -1;
    }

    function redactString(s) {
        return String(s)
            .replace(EMAIL_RE_G, '[email]')
            .replace(/^tel:.*$/i, 'tel:[redacted]');
    }

    function safeDecode(s) {
        try { return decodeURIComponent(String(s).replace(/\+/g, ' ')); } catch (e) { return String(s); }
    }

    // Haalt e-mailadressen en PII-parameters uit een URL (querystring en hash)
    function sanitizeUrl(url) {
        if (!url) return url;
        var hashIdx = url.indexOf('#');
        var hash = hashIdx > -1 ? url.substring(hashIdx) : '';
        var rest = hashIdx > -1 ? url.substring(0, hashIdx) : url;
        var qIdx = rest.indexOf('?');
        if (qIdx > -1) {
            var base = rest.substring(0, qIdx);
            var query = rest.substring(qIdx + 1).split('&').map(function(pair) {
                if (!pair) return pair;
                var eq = pair.indexOf('=');
                var k = eq > -1 ? pair.substring(0, eq) : pair;
                var v = eq > -1 ? pair.substring(eq + 1) : '';
                if (isPiiKey(safeDecode(k)) || EMAIL_RE.test(safeDecode(v))) return k + '=%5Bredacted%5D';
                return pair;
            }).join('&');
            rest = base + '?' + query;
        }
        if (hash && EMAIL_RE.test(safeDecode(hash))) hash = '#[redacted]';
        return redactString(rest) + hash;
    }

    function cleanValue(v) {
        if (typeof v !== 'string') return v;
        return /^https?:\/\//i.test(v) ? sanitizeUrl(v) : redactString(v);
    }

    // --- STORAGE HELPERS (veilig, browsers kunnen dit blokkeren) ---
    function storageGet(type, key) {
        try { return window[type].getItem(key); } catch (e) { return null; }
    }
    function storageSet(type, key, value) {
        try { window[type].setItem(key, value); } catch (e) {}
    }

    // --- COOKIE HELPERS ---
    function writeCookie(name, value, expires, domainAttr) {
      document.cookie = name + "=" + (value || "") + expires + "; path=/" + domainAttr + "; SameSite=Lax";
    }

    function setCookie(name, value, minutes) {
      var expires = "";
      if (minutes) {
        var date = new Date();
        date.setTime(date.getTime() + (minutes * 60 * 1000));
        expires = "; expires=" + date.toUTCString();
      }
      var domain = location.hostname.replace(/^www\./i, "");
      writeCookie(name, value, expires, "; domain=." + domain);
      // Lukt een cookie op het hoofddomein niet (bijv. IP-adres of afwijkend domein),
      // dan alleen op deze host proberen.
      if (getCookie(name) !== String(value || "")) writeCookie(name, value, expires, "");
    }

    function getCookie(name) {
      var nameEQ = name + "=";
      var ca = document.cookie.split(';');
      for(var i=0;i < ca.length;i++) {
        var c = ca[i];
        while (c.charAt(0)==' ') c = c.substring(1,c.length);
        if (c.indexOf(nameEQ) == 0) return c.substring(nameEQ.length,c.length);
      }
      return null;
    }

    function deleteCookie(name) {
      var domain = location.hostname.replace(/^www\./i, "");
      var past = "; expires=Thu, 01 Jan 1970 00:00:00 GMT";
      writeCookie(name, "", past, "; domain=." + domain);
      writeCookie(name, "", past, "");
    }

    // Kan dit script cookies schrijven én teruglezen? (Eén keer per pagina getest.)
    // Zo niet, dan zou elk event een nieuwe sessie lijken: dan anoniem meten.
    var cookiesOk = null;
    function cookiesWritable() {
      if (cookiesOk !== null) return cookiesOk;
      try {
        var probe = '_backendagency_ck';
        setCookie(probe, '1', 1);
        cookiesOk = getCookie(probe) === '1';
        deleteCookie(probe);
      } catch (e) {
        cookiesOk = false;
      }
      return cookiesOk;
    }

    // =====================================================================
    // CONSENT
    // =====================================================================
    // Leest Google Consent Mode uit. Bron 1: de consentstatus die GTM bijhoudt
    // (werkt ook voor CMP-templates in GTM). Bron 2: gtag('consent', ...) commando's
    // in de dataLayer. Zonder Consent Mode op de site geldt consentFallback.
    var dlConsent = { detected: false };

    function applyConsentCommand(obj) {
        if (!obj || typeof obj !== 'object' || obj[0] !== 'consent') return false;
        var mode = obj[1];
        var settings = obj[2];
        if ((mode !== 'default' && mode !== 'update') || !settings || typeof settings !== 'object') return true;
        dlConsent.detected = true;
        ['ad_storage', 'analytics_storage', 'ad_user_data', 'ad_personalization'].forEach(function(k) {
            var v = settings[k];
            if (v !== 'granted' && v !== 'denied') return;
            if (mode === 'update') {
                dlConsent[k] = v;
            } else if (!dlConsent['updated_' + k]) {
                // Meerdere defaults (bijv. per regio): 'denied' wint, we weten de regio niet
                if (v === 'denied' || !dlConsent[k]) dlConsent[k] = v;
            }
            if (mode === 'update') dlConsent['updated_' + k] = true;
        });
        return true;
    }

    function readGtmConsent(key) {
        try {
            var entries = window.google_tag_data && window.google_tag_data.ics && window.google_tag_data.ics.entries;
            var e = entries && entries[key];
            if (!e) return null;
            var v = (e.update !== undefined) ? e.update : e['default'];
            return v === true ? 'granted' : (v === false ? 'denied' : null);
        } catch (err) { return null; }
    }

    function consentValue(key) {
        return readGtmConsent(key) || dlConsent[key] || null;
    }

    function consentDetected() {
        return dlConsent.detected || readGtmConsent('analytics_storage') !== null;
    }

    function isGranted(key) {
        var v = consentValue(key);
        if (v) return v === 'granted';
        return consentFallback === 'granted';
    }

    // =====================================================================
    // CLIENT ID & SESSIE BEHEER
    // =====================================================================
    // Met analytics-toestemming: vaste cookies (zoals voorheen).
    // Zonder toestemming: geen cookies, alleen een tijdelijke ID voor deze pagina.
    var pageLoadId = Math.floor(Date.now() / 1000).toString();
    var tempClientId = Math.random().toString(36).substring(2) + '.' + pageLoadId;
    var usedCookies = false;
    var pendingSessionStart = false;
    var pendingFirstVisit = false;

    function anonymousIdentity() {
        pendingSessionStart = false;
        pendingFirstVisit = false;
        return { cid: tempClientId, sid: pageLoadId, sct: '1', persistent: false };
    }

    function getIdentity() {
        if (!isGranted('analytics_storage')) {
            if (usedCookies) {
                // Toestemming ingetrokken: eigen cookies opruimen
                deleteCookie(COOKIE_CID); deleteCookie(COOKIE_SID); deleteCookie(COOKIE_SCT);
                usedCookies = false;
            }
            return anonymousIdentity();
        }

        // Toestemming, maar cookies werken niet (geblokkeerd of niet te zetten)
        if (!cookiesWritable()) return anonymousIdentity();

        usedCookies = true;

        var cid = getCookie(COOKIE_CID);
        if (!cid) {
            var match = document.cookie.match(/(?:^|; )_ga=([^;]*)/);
            if (match) {
                var parts = match[1].split('.');
                if (parts.length >= 4) cid = parts[2] + '.' + parts[3];
            }
            if (!cid) cid = tempClientId;
            setCookie(COOKIE_CID, cid, TWO_YEARS_MIN);
        }

        var sid = getCookie(COOKIE_SID);
        var sct;
        if (!sid) {
            // Nieuwe sessie (eerste bezoek, of > 30 min geen activiteit)
            sid = Math.floor(Date.now() / 1000).toString();
            sct = (parseInt(getCookie(COOKIE_SCT) || "0", 10) + 1).toString();
            setCookie(COOKIE_SCT, sct, TWO_YEARS_MIN);
            pendingSessionStart = true;
            pendingFirstVisit = (sct === "1");
        } else {
            sct = getCookie(COOKIE_SCT) || "1";
        }
        setCookie(COOKIE_SID, sid, 30); // Verleng sessie bij elk event

        return { cid: cid, sid: sid, sct: sct, persistent: true };
    }

    // =====================================================================
    // CHATGPT ADS KLIK-ID (oppref)
    // =====================================================================
    // ChatGPT Ads zet ?oppref=... op de landingspagina. Met advertentie-toestemming
    // bewaren we die 30 dagen in een eigen cookie, zodat een latere aankoop aan de
    // klik gekoppeld kan worden. Zonder toestemming: niet bewaren, oude cookie weg.
    function getUrlParam(name) {
        var q = window.location.search.substring(1).split('&');
        for (var i = 0; i < q.length; i++) {
            var eq = q[i].indexOf('=');
            var k = eq > -1 ? q[i].substring(0, eq) : q[i];
            if (k === name) return eq > -1 ? q[i].substring(eq + 1) : '';
        }
        return null;
    }

    function rawDecode(s) {
        try { return decodeURIComponent(s); } catch (e) { return s; }
    }

    function getOppref() {
        var fromUrl = getUrlParam('oppref');
        fromUrl = fromUrl ? rawDecode(fromUrl) : null;
        if (!isGranted('ad_storage')) {
            if (getCookie(COOKIE_OPPREF)) deleteCookie(COOKIE_OPPREF);
            return fromUrl;
        }
        if (fromUrl) {
            if (cookiesWritable()) setCookie(COOKIE_OPPREF, encodeURIComponent(fromUrl), THIRTY_DAYS_MIN);
            return fromUrl;
        }
        var stored = getCookie(COOKIE_OPPREF);
        return stored ? rawDecode(stored) : null;
    }

    // =====================================================================
    // GOOGLE ADS KLIK-ID (gclid / gbraid / wbraid)
    // =====================================================================
    // Google Ads zet de klik-ID alleen op de landingspagina. De aankoop volgt
    // later op een andere pagina; zonder klik-ID kan Google Ads de conversie niet
    // aan de klik koppelen. Met advertentie-toestemming bewaren we de laatste
    // klik-ID 90 dagen in een eigen cookie op het domein van de klant.
    function getAdClick() {
        var fromUrl = null;
        for (var i = 0; i < AD_CLICK_KEYS.length && !fromUrl; i++) {
            var v = getUrlParam(AD_CLICK_KEYS[i]);
            if (v) fromUrl = { type: AD_CLICK_KEYS[i], id: rawDecode(v) };
        }
        if (!isGranted('ad_storage')) {
            if (getCookie(COOKIE_ADCLICK)) deleteCookie(COOKIE_ADCLICK);
            return fromUrl;
        }
        if (fromUrl) {
            if (cookiesWritable()) setCookie(COOKIE_ADCLICK, encodeURIComponent(fromUrl.type + ':' + fromUrl.id), NINETY_DAYS_MIN);
            return fromUrl;
        }
        var stored = getCookie(COOKIE_ADCLICK);
        if (!stored) return null;
        stored = rawDecode(stored);
        var sep = stored.indexOf(':');
        var type = sep > -1 ? stored.substring(0, sep) : '';
        if (AD_CLICK_KEYS.indexOf(type) === -1) return null;
        return { type: type, id: stored.substring(sep + 1) };
    }

    // =====================================================================
    // OVERIGE KLIK-ID'S (fbclid / msclkid / ttclid / li_fat_id)
    // =====================================================================
    // Zelfde aanpak als de Google Ads klik-ID: met advertentie-toestemming 90 dagen
    // bewaren, zodat een latere aankoop aan de klik gekoppeld kan worden.
    function getOtherClickIds() {
        var fromUrl = {};
        var hasUrl = false;
        for (var i = 0; i < OTHER_CLICK_KEYS.length; i++) {
            var v = getUrlParam(OTHER_CLICK_KEYS[i]);
            if (v) { fromUrl[OTHER_CLICK_KEYS[i]] = rawDecode(v); hasUrl = true; }
        }
        if (!isGranted('ad_storage')) {
            if (getCookie(COOKIE_CLICKIDS)) deleteCookie(COOKIE_CLICKIDS);
            return fromUrl;
        }
        var stored = {};
        try { stored = JSON.parse(rawDecode(getCookie(COOKIE_CLICKIDS) || '') || '{}') || {}; } catch (e) { stored = {}; }
        if (typeof stored !== 'object' || Array.isArray(stored)) stored = {};
        if (hasUrl) {
            for (var k in fromUrl) {
                if (Object.prototype.hasOwnProperty.call(fromUrl, k)) stored[k] = fromUrl[k];
            }
            if (cookiesWritable()) setCookie(COOKIE_CLICKIDS, encodeURIComponent(JSON.stringify(stored)), NINETY_DAYS_MIN);
        }
        var out = {};
        for (var j = 0; j < OTHER_CLICK_KEYS.length; j++) {
            var key = OTHER_CLICK_KEYS[j];
            if (stored[key]) out[key] = String(stored[key]).substring(0, 500);
        }
        return out;
    }

    // =====================================================================
    // EVENT-ID (ontdubbeling browser- en server-events, ook richting CAPI)
    // =====================================================================
    function newEventId() {
        try {
            if (window.crypto && typeof window.crypto.randomUUID === 'function') return window.crypto.randomUUID();
        } catch (e) {}
        var s = '';
        for (var i = 0; i < 32; i++) s += Math.floor(Math.random() * 16).toString(16);
        return s.substring(0, 8) + '-' + s.substring(8, 12) + '-4' + s.substring(13, 16) + '-' +
            s.substring(16, 20) + '-' + s.substring(20, 32);
    }

    // =====================================================================
    // IDENTITEIT: GEHASHTE E-MAIL EN USER-ID
    // =====================================================================
    // Het e-mailadres zelf wordt NOOIT verstuurd (PII-filter blijft gelden).
    // Alleen een SHA-256-hash van het genormaliseerde adres, en alleen met
    // analytics-toestemming. De hash wordt voor de rest van de sessie onthouden.
    var EMAIL_KEYS = ['email', 'user_email', 'customer_email', 'billing_email', 'email_address', 'sha256_email_address'];

    function findEmail(data, eventName) {
        if (!data || typeof data !== 'object') return null;
        var candidates = [];
        if (data.user_data && typeof data.user_data === 'object') {
            candidates.push(data.user_data.email, data.user_data.email_address, data.user_data.sha256_email_address);
        }
        if (data.enhanced_conversion_data && typeof data.enhanced_conversion_data === 'object') {
            candidates.push(data.enhanced_conversion_data.email);
        }
        if (IDENT_EVENTS.indexOf(eventName) > -1 || data.user_data) {
            for (var i = 0; i < EMAIL_KEYS.length; i++) candidates.push(findKey(data, EMAIL_KEYS[i]));
        }
        for (var j = 0; j < candidates.length; j++) {
            var c = candidates[j];
            if (typeof c !== 'string') continue;
            c = c.trim().toLowerCase();
            if (/^[a-f0-9]{64}$/.test(c)) return { hashed: c };   // al gehasht aangeleverd
            if (EMAIL_RE.test(c) && c.indexOf('@') > 0) return { plain: c };
        }
        return null;
    }

    function storedEmailHash() {
        return storageGet('sessionStorage', STORAGE_EMAIL_HASH) || storageGet('localStorage', STORAGE_EMAIL_HASH);
    }

    function rememberEmailHash(h) {
        if (!h) return;
        storageSet('sessionStorage', STORAGE_EMAIL_HASH, h);
        if (isGranted('analytics_storage')) storageSet('localStorage', STORAGE_EMAIL_HASH, h);
    }

    function sha256Hex(text) {
        try {
            if (!window.crypto || !window.crypto.subtle || typeof TextEncoder === 'undefined') return null;
            return window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)).then(function(buf) {
                var bytes = new Uint8Array(buf);
                var hex = '';
                for (var i = 0; i < bytes.length; i++) hex += ('0' + bytes[i].toString(16)).slice(-2);
                return hex;
            });
        } catch (e) { return null; }
    }

    function findUserId(data, ecommerceObj) {
        var uid = firstDefined(data.user_id, data.userId, data.customer_id, data.customerId,
            ecommerceObj && ecommerceObj.customer_id, data.user && typeof data.user === 'object' ? data.user.id : null);
        if (uid === null || typeof uid === 'object') return null;
        uid = String(uid).trim();
        if (!uid || EMAIL_RE.test(uid) || uid.length > 128) return null;  // nooit een e-mailadres als ID
        return uid;
    }

    document.addEventListener('visibilitychange', function() {
        isPaused = document.hidden;
        if(!isPaused) lastEventTime = Date.now();
    });

    // =====================================================================
    // DUBBELE AANKOPEN TEGENGAAN
    // =====================================================================
    // Een purchase met hetzelfde transaction_id wordt maar één keer verstuurd
    // (ook na herladen van de bedankpagina of later openen via de bevestigingsmail).
    var TX_STORAGE_KEY = '_backendagency_tx';
    var TX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
    var txMemory = [];

    function isDuplicatePurchase(tid) {
        var id = String(tid);
        if (txMemory.indexOf(id) > -1) return true;

        // Met toestemming localStorage (blijvend), anders alleen sessionStorage
        var type = isGranted('analytics_storage') ? 'localStorage' : 'sessionStorage';
        var now = Date.now();
        var list = [];
        try { list = JSON.parse(storageGet(type, TX_STORAGE_KEY) || '[]') || []; } catch (e) { list = []; }
        if (!Array.isArray(list)) list = [];
        list = list.filter(function(x) { return x && x.id && (now - x.t) < TX_TTL_MS; });

        for (var i = 0; i < list.length; i++) {
            if (list[i].id === id) return true;
        }

        txMemory.push(id);
        list.push({ id: id, t: now });
        storageSet(type, TX_STORAGE_KEY, JSON.stringify(list.slice(-50)));
        return false;
    }

    // =====================================================================
    // ITEMS NAAR GA4-FORMAAT (pr1=id...~nm...~pr...)
    // =====================================================================
    var MAX_ITEMS = 200; // GA4-limiet per event
    var ITEM_FIELDS = [
        ['id', ['item_id', 'id', 'item_sku', 'sku', 'magento_sku']],
        ['nm', ['item_name', 'name']],
        ['af', ['affiliation']],
        ['cp', ['coupon']],
        ['ds', ['discount'], 'num'],
        ['lp', ['index', 'position'], 'int'],
        ['br', ['item_brand', 'brand']],
        ['ca', ['item_category', 'category']],
        ['c2', ['item_category2']],
        ['c3', ['item_category3']],
        ['c4', ['item_category4']],
        ['c5', ['item_category5']],
        ['li', ['item_list_id']],
        ['ln', ['item_list_name', 'list']],
        ['va', ['item_variant', 'variant']],
        ['pr', ['price'], 'num'],
        ['qt', ['quantity'], 'int']
    ];

    function encodeItem(item) {
        if (!item || typeof item !== 'object') return null;
        var parts = [];
        ITEM_FIELDS.forEach(function(f) {
            var raw = null;
            for (var i = 0; i < f[1].length && raw === null; i++) raw = firstDefined(item[f[1][i]]);
            if (raw === null || typeof raw === 'object') return;
            var out;
            if (f[2] === 'num') {
                out = parseAmount(raw);
                if (out === null) return;
            } else if (f[2] === 'int') {
                out = parseInt(raw, 10);
                if (isNaN(out)) return;
            } else {
                out = encodeURIComponent(String(raw).replace(/~/g, '-'));
            }
            parts.push(f[0] + out);
        });
        return parts.length ? parts.join('~') : null;
    }

    // =====================================================================
    // HOOFD VERZEND FUNCTIE
    // =====================================================================
    var ECOMMERCE_EVENTS = ['purchase', 'refund', 'begin_checkout', 'add_payment_info', 'add_shipping_info',
        'add_to_cart', 'remove_from_cart', 'view_cart', 'view_item', 'view_item_list', 'select_item',
        'add_to_wishlist', 'view_promotion', 'select_promotion'];

    function sendToSgtm(data) {
      if (!data || !data.event) return;

      // Hetzelfde dataLayer-object nooit twee keer verwerken
      if (sentObjects.indexOf(data) > -1) return;
      sentObjects.push(data);

      // Gehashte e-mail bepalen (alleen met analytics-toestemming). Hashen is
      // asynchroon: dan wordt dit event pas na het hashen verstuurd.
      var analyticsOk = isGranted('analytics_storage');
      var email = null;
      // Eigen klik-events (email_click) bevatten het adres van de site, niet van de bezoeker:
      // nooit als bezoekers-e-mail gebruiken.
      var eigenObject = ownObjects.indexOf(data) > -1;
      try { email = (analyticsOk && !eigenObject) ? findEmail(data, String(data.event)) : null; } catch (e) { email = null; }
      if (email && email.hashed) {
          rememberEmailHash(email.hashed);
          buildAndSend(data, email.hashed);
          return;
      }
      if (email && email.plain) {
          var pending = sha256Hex(email.plain);
          if (pending && typeof pending.then === 'function') {
              pending.then(function(h) { rememberEmailHash(h); buildAndSend(data, h); },
                           function() { buildAndSend(data, storedEmailHash()); });
              return;
          }
      }
      buildAndSend(data, analyticsOk ? storedEmailHash() : null);
    }

    function buildAndSend(data, emailHash) {
      // GTM's eigen events: alleen paginaweergaven doorlaten. Klikken, scrolls en
      // formulieren meet dit script zelf; gtm.linkClick/gtm.scroll/gtm.formSubmit zouden
      // dubbel tellen, en gtm.dom/gtm.load/gtm.init/gtm.timer e.d. zijn ruis.
      var eventMap = {
        'gtm.js': 'page_view',
        'gtm.historyChange': 'page_view',
        'gtm.historyChange-v2': 'page_view'
      };
      var eventName = eventMap[data.event] || data.event;
      if (!eventMap[data.event] && String(data.event).indexOf('gtm.') === 0) return;

      // --- ECOMMERCE WAARDEN ---
      var ecommerceObj = (data.ecommerce && typeof data.ecommerce === 'object') ? data.ecommerce : {};
      var uaPurchase = (ecommerceObj.purchase && typeof ecommerceObj.purchase === 'object') ? ecommerceObj.purchase : {};
      var uaActionField = (uaPurchase.actionField && typeof uaPurchase.actionField === 'object') ? uaPurchase.actionField : {};

      var tid = firstDefined(
          data.transaction_id, ecommerceObj.transaction_id, uaPurchase.transaction_id, uaActionField.id,
          data.transactionId, ecommerceObj.transactionId
      );
      var isEcommerce = !!data.ecommerce || tid !== null || ECOMMERCE_EVENTS.indexOf(eventName) > -1;
      // Diep zoeken alleen bij ecommerce-events, zodat een willekeurig 'value'-veld
      // in een ander event niet als omzet wordt meegestuurd.
      if (tid === null && isEcommerce) tid = firstDefined(findKey(data, 'transaction_id'), findKey(data, 'transactionId'));

      if (eventName === 'purchase' && tid !== null && isDuplicatePurchase(tid)) {
          if (isDebug) console.warn('BackendAgency Tracker: dubbele purchase overgeslagen:', tid);
          return;
      }

      // GA4 (value), UA enhanced (actionField.revenue), UA standaard (transactionTotal)
      // en veelgebruikte shop-plugin varianten.
      var rawVal = firstDefined(
          ecommerceObj.value, data.value, uaPurchase.value,
          uaActionField.revenue, ecommerceObj.revenue, data.revenue,
          data.transactionTotal, ecommerceObj.transactionTotal,
          data.transaction_total, data.order_total, data.orderTotal, data.order_value
      );
      if (rawVal === null && isEcommerce) {
          rawVal = firstDefined(findKey(data, 'value'), findKey(data, 'revenue'), findKey(data, 'transactionTotal'));
      }
      var val = parseAmount(rawVal);

      var cur = firstDefined(
          ecommerceObj.currency, data.currency, uaPurchase.currency,
          ecommerceObj.currencyCode, data.currencyCode, data.transactionCurrency,
          isEcommerce ? findKey(data, 'currency') : null, 'EUR'
      );
      cur = String(cur).trim().toUpperCase();

      var coupon = firstDefined(ecommerceObj.coupon, uaActionField.coupon, data.coupon);
      var affiliation = firstDefined(ecommerceObj.affiliation, uaActionField.affiliation, data.affiliation);
      var shipping = parseAmount(firstDefined(ecommerceObj.shipping, uaActionField.shipping, data.shipping, data.transactionShipping));
      var tax = parseAmount(firstDefined(ecommerceObj.tax, uaActionField.tax, data.tax, data.transactionTax));

      // --- BASIS PARAMETERS ---
      var identity = getIdentity();

      var params = [
        'v=2', 'tid=' + measurementId, 'cid=' + encodeURIComponent(identity.cid),
        'sid=' + identity.sid, 'sct=' + identity.sct, 'en=' + encodeURIComponent(eventName),
        'dl=' + encodeURIComponent(sanitizeUrl(window.location.href)),
        'dr=' + encodeURIComponent(sanitizeUrl(document.referrer || '')),
        'ul=' + (navigator.language || 'nl-nl').toLowerCase(), 'seg=1'
      ];
      // Paginatitel (komt in sGTM/BigQuery als page_title); e-mailadressen eruit, zoals bij de URL
      var titel = redactString(String(document.title || '')).replace(/\s+/g, ' ').trim().substring(0, 300);
      if (titel) params.push('dt=' + encodeURIComponent(titel));

      // Sessiedata ook als event parameters, zodat BQ deze direct pakt
      params.push('ep.ga_session_id=' + encodeURIComponent(identity.sid));
      params.push('epn.ga_session_number=' + encodeURIComponent(identity.sct));
      // Geen vaste ID (geen toestemming of geen cookies): de server voegt deze hits samen
      if (!identity.persistent) params.push('ep.ba_anon=1');

      if (isDebug) params.push('_dbg=1');

      // Uniek ID per event (ontdubbeling in BigQuery en richting Meta CAPI e.d.)
      var eventId = newEventId();
      params.push('ep.event_id=' + encodeURIComponent(eventId));

      // Sessiestart / eerste bezoek alleen op het eerste event van een nieuwe sessie
      var isSessionStart = false;
      if (pendingSessionStart) {
          isSessionStart = true;
          params.push('_ss=1');
          params.push('ep.ba_session_start=1');
          if (pendingFirstVisit) params.push('_fv=1');
          pendingSessionStart = false;
          pendingFirstVisit = false;
      }

      // Consent Mode status voor sGTM (G1 + ad_storage + analytics_storage)
      var hasConsentMode = consentDetected();
      if (hasConsentMode) {
          params.push('gcs=G1' + (isGranted('ad_storage') ? '1' : '0') + (isGranted('analytics_storage') ? '1' : '0'));
      }

      var engagementTime = isPaused ? 0 : (Date.now() - lastEventTime);
      if (engagementTime > 0 && engagementTime < 1800000) params.push('_et=' + engagementTime);

      params.push('ep.tenant_id=' + encodeURIComponent(tenantId));

      // ChatGPT Ads klik-ID voor de server-tag (OpenAI Conversions API)
      var oppref = getOppref();
      if (oppref) params.push('ep.oppref=' + encodeURIComponent(oppref));

      // Google Ads klik-ID voor de server-tag (Google Ads conversies)
      var adClick = getAdClick();
      if (adClick && adClick.id) params.push('ep.ba_' + adClick.type + '=' + encodeURIComponent(adClick.id));

      // Overige klik-ID's (Meta, Microsoft, TikTok, LinkedIn)
      var otherClicks = getOtherClickIds();
      for (var ck in otherClicks) {
          if (Object.prototype.hasOwnProperty.call(otherClicks, ck)) {
              params.push('ep.ba_' + ck + '=' + encodeURIComponent(otherClicks[ck]));
          }
      }

      // Identiteit: user-ID (GA4 'uid') en gehashte e-mail, alleen met analytics-toestemming
      var userId = null;
      if (isGranted('analytics_storage')) {
          userId = findUserId(data, ecommerceObj);
          if (userId) storageSet('sessionStorage', '_backendagency_uid', userId);
          else userId = storageGet('sessionStorage', '_backendagency_uid');
      }
      if (userId) {
          params.push('uid=' + encodeURIComponent(userId));
          params.push('ep.ba_user_id=' + encodeURIComponent(userId));
      }
      // Gehashte e-mail via het standaard veld voor user-provided data (em), niet als
      // gewone event-parameter: die zou sGTM doorsturen naar GA4 (niet toegestaan).
      if (emailHash) params.push('em=' + encodeURIComponent('tv.1~em.' + emailHash));
      params.push('ep.login_state=' + (userId ? 'logged_in' : 'guest'));

      // Volledige consentstatus (naast gcs) als losse parameters
      if (hasConsentMode) {
          ['analytics_storage', 'ad_storage', 'ad_user_data', 'ad_personalization'].forEach(function(ck2) {
              var cv = consentValue(ck2);
              params.push('ep.consent_' + ck2 + '=' + (cv || (isGranted(ck2) ? 'granted' : 'denied')));
          });
      }

      if (tid !== null) params.push('ep.transaction_id=' + encodeURIComponent(tid));
      if (val !== null) {
          params.push('epn.value=' + val);
      } else if (rawVal !== null && isDebug) {
          console.warn('BackendAgency Tracker: kon transactiewaarde niet lezen:', rawVal);
      }
      if (cur) params.push('cu=' + encodeURIComponent(cur));
      if (coupon !== null && typeof coupon !== 'object') params.push('ep.coupon=' + encodeURIComponent(coupon));
      if (affiliation !== null && typeof affiliation !== 'object') params.push('ep.affiliation=' + encodeURIComponent(affiliation));
      if (shipping !== null) params.push('epn.shipping=' + shipping);
      if (tax !== null) params.push('epn.tax=' + tax);

      // --- ITEM EXTRACTIE ---
      var items = null;
      if (Array.isArray(ecommerceObj.items)) {
          items = ecommerceObj.items;
      } else if (Array.isArray(data.items)) {
          items = data.items;
      } else if (Array.isArray(uaPurchase.products)) {
          items = uaPurchase.products;
      } else if (Array.isArray(data.transactionProducts)) {
          items = data.transactionProducts;
      } else if (isEcommerce) {
          items = findKey(data, 'items');
      }

      if (!items && data.eventSettingsTable && Array.isArray(data.eventSettingsTable)) {
        for (var k = 0; k < data.eventSettingsTable.length; k++) {
          if (data.eventSettingsTable[k].parameter === 'items') {
            items = data.eventSettingsTable[k].parameterValue;
            break;
          }
        }
      }

      if (Array.isArray(items)) {
          var n = 0;
          for (var ii = 0; ii < items.length && n < MAX_ITEMS; ii++) {
              var enc = encodeItem(items[ii]);
              if (enc) { n++; params.push('pr' + n + '=' + enc); }
          }
      }

      // --- DUAL TRACKING: GA4 (PLAT) + BIGQUERY (extra_data JSON) ---
      var skip = ['event', 'gtm', 'ecommerce', 'eventModel', 'items', 'eventCallback', 'eventTimeout', 'eventSettingsTable', 'user', 'breadcrumb', 'debug_firestore_test'];
      // Al hierboven genormaliseerd verstuurd; niet nog een keer als ruwe parameter
      // (een dubbele 'value' zou de numerieke epn.value overschrijven).
      var handled = ['value', 'currency', 'transaction_id', 'coupon', 'affiliation', 'shipping', 'tax'];
      var bqData = {};

      bqData.ga_session_id = identity.sid;
      bqData.ga_session_number = identity.sct;
      if (!identity.persistent) bqData.ba_anon = '1';
      if (tid !== null) bqData.transaction_id = tid;
      if (val !== null) bqData.value = val;
      if (cur) bqData.currency = cur;
      if (coupon !== null && typeof coupon !== 'object') bqData.coupon = coupon;
      if (affiliation !== null && typeof affiliation !== 'object') bqData.affiliation = affiliation;
      if (shipping !== null) bqData.shipping = shipping;
      if (tax !== null) bqData.tax = tax;
      if (hasConsentMode) {
          bqData.consent_analytics_storage = isGranted('analytics_storage') ? 'granted' : 'denied';
          bqData.consent_ad_storage = isGranted('ad_storage') ? 'granted' : 'denied';
          bqData.consent_ad_user_data = isGranted('ad_user_data') ? 'granted' : 'denied';
          bqData.consent_ad_personalization = isGranted('ad_personalization') ? 'granted' : 'denied';
      }
      bqData.event_id = eventId;
      if (isSessionStart) bqData.ba_session_start = '1';
      if (adClick && adClick.id) bqData['ba_' + adClick.type] = adClick.id;
      for (var ck3 in otherClicks) {
          if (Object.prototype.hasOwnProperty.call(otherClicks, ck3)) bqData['ba_' + ck3] = otherClicks[ck3];
      }
      if (userId) bqData.ba_user_id = userId;
      bqData.login_state = userId ? 'logged_in' : 'guest';

      for (var key in data) {
        if (Object.prototype.hasOwnProperty.call(data, key) && skip.indexOf(key) === -1 && handled.indexOf(key) === -1) {
          var v = data[key];
          if (v === null || typeof v === 'object' || typeof v === 'function') continue;
          // Persoonsgegevens (e-mail, telefoon, naam, adres, ...) nooit meesturen
          // Uitzondering: het e-mailadres/telefoonnummer uit een mailto:/tel:-link die dit script zelf
          // meet (email_click/phone_click). Dat is het gepubliceerde contactadres van de site zelf, geen
          // gegevens van de bezoeker. Events die de site zelf in de dataLayer zet, vallen hier niet onder.
          var siteContact = ownObjects.indexOf(data) > -1 && SITE_CONTACT_KEYS.indexOf(key) > -1;
          if (!siteContact && isPiiKey(key)) continue;
          if (!siteContact) v = cleanValue(v);
          params.push((isNumericValue(v) ? 'epn.' : 'ep.') + key + '=' + encodeURIComponent(v));
          bqData[key] = v;
        }
      }

      if (Array.isArray(items) && items.length > 0) {
          try {
              bqData.items = JSON.stringify(items);
          } catch (e) {
              bqData.items = '[]';
          }
      }

      var safeExtraData = "{}";
      try {
          safeExtraData = JSON.stringify(bqData);
      } catch (e) {
          safeExtraData = '{"error": "circular_reference_avoided"}';
      }
      params.push('ep.extra_data=' + encodeURIComponent(safeExtraData));

      // --- VERZENDING ---
      var fullUrl = serverBaseUrl.replace(/\/$/, "") + '/g/collect?' + params.join('&');

      if (navigator.sendBeacon) {
          navigator.sendBeacon(fullUrl);
      } else if (window.fetch) {
          fetch(fullUrl, { method: 'GET', mode: 'no-cors', keepalive: true });
      } else {
          try {
              var xhr = new XMLHttpRequest();
              xhr.open('GET', fullUrl, true);
              xhr.send();
          } catch (e) {}
      }
      lastEventTime = Date.now();
    }

    function safePush(obj) {
        try { window.dataLayer.push(obj); } catch (err) {}
    }

    // Objecten die dit script zelf maakt (zie de uitzondering op de PII-filter in buildAndSend)
    var ownObjects = [];
    var SITE_CONTACT_KEYS = ['link_email', 'link_phone'];

    function ownPush(obj) {
        ownObjects.push(obj);
        if (ownObjects.length > 50) ownObjects.shift();
        safePush(obj);
    }

    // =====================================================================
    // AUTO-TRACKERS
    // =====================================================================

    // --- YOUTUBE (API alleen laden als er een YouTube-video op de pagina staat) ---
    var YT_SRC = /youtube(-nocookie)?\.com/i;

    var existingYTReady = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = function() {
        if (typeof existingYTReady === 'function') {
            existingYTReady();
        }
        var frames = document.getElementsByTagName('iframe');
        for (var i = 0; i < frames.length; i++) {
            if (YT_SRC.test(frames[i].src || '')) {
                new YT.Player(frames[i], { events: { 'onStateChange': function(e) {
                    var s = { '0': 'video_complete', '1': 'video_start' };
                    if (s[e.data]) {
                        try {
                            window.dataLayer.push({ event: s[e.data], video_title: e.target.getVideoData().title });
                        } catch(err) {}
                    }
                }}});
            }
        }
    };

    var ytRequested = false;
    function maybeLoadYouTubeApi() {
        if (ytRequested) return;
        var frames = document.getElementsByTagName('iframe');
        var found = false;
        for (var i = 0; i < frames.length; i++) {
            if (YT_SRC.test(frames[i].src || '')) { found = true; break; }
        }
        if (!found) return;
        ytRequested = true;
        if (typeof YT === 'undefined' || typeof YT.Player === 'undefined') {
            var ytTag = document.createElement('script');
            ytTag.src = "https://www.youtube.com/iframe_api";
            (document.head || document.documentElement).appendChild(ytTag);
        }
    }
    maybeLoadYouTubeApi();
    document.addEventListener('DOMContentLoaded', maybeLoadYouTubeApi);
    window.addEventListener('load', maybeLoadYouTubeApi);

    // --- KLIKKEN ---
    // mailto: en tel: krijgen een eigen event met het adres/nummer, zodat je per contactadres
    // (info@, sales@) of telefoonnummer een conversie kunt maken. Overige links blijven 'click'.
    function linkText(a) {
        return String(a.innerText || '').replace(/\s+/g, ' ').trim().substring(0, 100);
    }

    document.addEventListener('click', function(e) {
        var a = e.target;
        while (a && a.tagName !== 'A' && a.nodeType === 1) {
            a = a.parentNode;
        }

        if (!a || !a.href) return;
        var href = String(a.getAttribute('href') || a.href).trim();
        var proto = href.substring(0, 7).toLowerCase();

        if (proto === 'mailto:') {
            var adres = safeDecode(href.substring(7).split('?')[0].split(',')[0]).trim().toLowerCase();
            if (!adres) return;
            ownPush({ event: 'email_click', link_email: adres.substring(0, 120),
                      link_domain: adres.indexOf('@') > -1 ? adres.split('@')[1] : '', link_text: linkText(a) });
            return;
        }
        if (href.substring(0, 4).toLowerCase() === 'tel:') {
            var ruw = href.substring(4);
            try { ruw = decodeURIComponent(ruw); } catch (err) {}
            var nummer = ruw.replace(/\(0\)/g, '').replace(/[^0-9+]/g, '');
            if (!nummer) return;
            ownPush({ event: 'phone_click', link_phone: nummer.substring(0, 30), link_text: linkText(a) });
            return;
        }

        var isExternal = a.hostname !== window.location.hostname;
        if (isExternal) safePush({ event: 'click', outbound: true, link_url: a.href });
        else safePush({ event: 'click', link_url: a.href, link_text: linkText(a) });
    }, true);

    // --- FORMULIEREN ---
    // form_abandonment: alleen formulieren waarin iets is ingevuld en die niet zijn
    // verstuurd, één keer per formulier, op het moment dat de bezoeker de pagina verlaat.
    var formStates = [];

    function getFormState(form) {
        for (var i = 0; i < formStates.length; i++) {
            if (formStates[i].form === form) return formStates[i];
        }
        var st = { form: form, touched: false, submitted: false, reported: false, lastField: 'unknown' };
        formStates.push(st);
        return st;
    }

    // Herkenbare naam voor een formulier: id, name, data-attribuut, het actiepad, een betekenisvolle
    // class of (als laatste redmiddel) 'form@<pagina>'. Vroeger werd dat vaak alleen 'form'.
    var GENERIEKE_CLASSES = /^(form|forms|row|col|container|wrapper|clearfix|js-|is-|has-|needs-validation|validate|ng-|was-validated)/i;

    function formIdOf(form) {
        if (!form) return 'no_form';
        // getAttribute i.p.v. form.id: een veld met name="id" in het formulier overschrijft form.id
        var id = form.getAttribute('id') || form.getAttribute('name') || form.getAttribute('data-form-id') ||
                 form.getAttribute('data-formid') || form.getAttribute('data-form') || form.getAttribute('aria-label');
        if (id) return String(id).trim().substring(0, 100);
        var actie = form.getAttribute('action');
        if (actie) {
            try {
                var pad = new URL(actie, location.href).pathname;
                if (pad && pad !== location.pathname && pad !== '/') return 'action:' + pad.substring(0, 90);
            } catch (err) {}
        }
        var classes = String(form.getAttribute('class') || '').split(/\s+/);
        for (var i = 0; i < classes.length; i++) {
            if (classes[i] && !GENERIEKE_CLASSES.test(classes[i])) return 'class:' + classes[i].substring(0, 90);
        }
        return 'form@' + location.pathname.substring(0, 90);
    }

    // Soort formulier: 'search' (zoekveld), 'filter' (filters/sorteren) of 'form' (de rest).
    var ZOEKVELDEN = /^(q|s|search|query|zoek|zoekterm|zoekopdracht|keyword|keywords|k|term|searchterm|search_query)$/i;
    // Ook winkel-formulieren die geen lead zijn: taal/land/valuta kiezen en product in winkelmand
    // (add_to_cart wordt apart gemeten).
    var FILTERWOORDEN = /filter|facet|sort|orderby|order-by|layered|refine|localization|currency|country-selector|language-selector|\/cart\/add|\/cart\/change|add-to-cart|addtocart/i;

    function zoekveldVan(form) {
        if (!form || !form.elements) return null;
        for (var i = 0; i < form.elements.length; i++) {
            var el = form.elements[i];
            if (el.type === 'search' || (el.tagName === 'INPUT' && ZOEKVELDEN.test(el.name || ''))) return el;
        }
        return null;
    }

    function formSoort(form) {
        if (!form || form.tagName !== 'FORM') return 'form';
        var kenmerken = [form.getAttribute('id'), form.getAttribute('name'), form.getAttribute('class'), form.getAttribute('action'),
                         form.getAttribute('role')].join(' ');
        if (String(form.getAttribute('role') || '').toLowerCase() === 'search' || zoekveldVan(form) ||
            /(^|[^a-z])(search|zoek)/i.test(kenmerken)) {
            return 'search';
        }
        if (FILTERWOORDEN.test(kenmerken)) return 'filter';
        // Formulieren met expliciet method="get" en zonder contactvelden zijn vrijwel altijd filters of
        // sorteringen. Zonder method-attribuut (JS-formulieren, HubSpot) blijft het gewoon een formulier.
        if (String(form.getAttribute('method') || '').toLowerCase() === 'get' &&
            !form.querySelector('textarea, input[type=email], input[type=tel], input[type=password]')) {
            return 'filter';
        }
        return 'form';
    }

    function onFieldChange(e) {
        var t = e.target;
        if (!t || ['INPUT', 'SELECT', 'TEXTAREA'].indexOf(t.tagName) === -1) return;
        if (t.type === 'hidden' || t.type === 'submit' || t.type === 'button') return;
        // Alleen echte formulieren: losse velden (zoekbalken zonder form) en zoek-/filterformulieren
        // gaven veel ruis in form_abandonment.
        if (!t.form || formSoort(t.form) !== 'form') return;
        var st = getFormState(t.form);
        st.touched = true;
        st.lastField = t.id || t.name || 'unknown';
    }
    document.addEventListener('input', onFieldChange, true);
    document.addEventListener('change', onFieldChange, true);

    document.addEventListener('submit', function(e) {
        var form = e.target;
        var soort = formSoort(form);
        if (soort === 'search') {
            var veld = zoekveldVan(form);
            var term = veld ? String(veld.value || '').trim().substring(0, 100) : '';
            safePush({ event: 'search', search_term: term, form_id: formIdOf(form) });
            return;
        }
        if (soort === 'filter') return;  // filters en sorteren zijn geen conversie
        var st = getFormState(form);
        st.submitted = true;
        safePush({ event: 'form_submit', form_id: formIdOf(form) });
    }, true);

    window.addEventListener('pagehide', function() {
        formStates.forEach(function(st) {
            if (st.form && st.touched && !st.submitted && !st.reported) {
                st.reported = true;
                safePush({ event: 'form_abandonment', form_id: formIdOf(st.form), field_id: st.lastField });
            }
        });
    });

    // --- SCROLL ---
    var sc = [25, 50, 75, 90];
    window.addEventListener('scroll', function() {
        var scrollable = document.documentElement.scrollHeight - document.documentElement.clientHeight;
        if (scrollable <= 0) return;
        var p = (document.documentElement.scrollTop || document.body.scrollTop) / scrollable * 100;
        sc = sc.filter(function(s) {
            if (p > s) {
                safePush({ event: 'scroll', percent_scrolled: s });
                return false;
            }
            return true;
        });
    }, {passive: true});

    // =====================================================================
    // INITIALISATIE
    // =====================================================================
    function handleEntry(obj, label) {
        if (!obj || typeof obj !== 'object') return;
        try {
            if (applyConsentCommand(obj)) return;
            if (obj.event) sendToSgtm(obj);
        } catch (error) {
            console.error("BackendAgency Tracker waarschuwing - " + label + ":", error);
        }
    }

    if (!window.dataLayer) window.dataLayer = [];
    var originalPush = window.dataLayer.push;

    window.dataLayer.push = function() {
      var args = Array.prototype.slice.call(arguments);
      args.forEach(function(obj) { handleEntry(obj, 'dataLayer afhandeling'); });
      return originalPush.apply(window.dataLayer, arguments);
    };

    window.dataLayer.forEach(function(obj) { handleEntry(obj, 'initiële afhandeling'); });

})();

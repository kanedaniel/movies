const { addExtra } = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const puppeteer = addExtra(require('puppeteer-core'));
puppeteer.use(StealthPlugin());

const fs = require('fs');
const path = require('path');

const {
  loadTitleRules,
  parseTitle,
  splitDoubleFeature,
  displayTitle,
  generateQueryVariants,
  scoreCandidate
} = require('./title-pipeline');
const { mergeSessions, applyFallback, updateHealth, sortSavedFilms, findOverride } = require('./session-data');

// ============================================================================
// CONFIGURATION
// ============================================================================
// `npm run scrape:test` = today only, written to test-output/, TMDB key optional.
const TEST_MODE = process.argv.includes('--test');
const DAYS_TO_SCRAPE = Number(process.env.SCRAPE_DAYS) || (TEST_MODE ? 1 : 7);

const OUTPUT_FILENAME = 'sessions.json';
const DATA_DIR = path.join(__dirname, '..', 'data');
const OUTPUT_DIR = TEST_MODE ? path.join(__dirname, '..', 'test-output') : DATA_DIR;

const TMDB_API_KEY = process.env.TMDB_API_KEY;
const TMDB_BASE = 'https://api.themoviedb.org/3';
const TMDB_GIVE_UP_AFTER = 5; // failed lookups in a row: it's down, so stop asking

const SCORE_OK = 0.8;        // at or above: confident match
const SCORE_FLOOR = 0.65;    // below: better to show no poster than the wrong one
const AMBIGUOUS_GAP = 0.03;  // top two ranked within this: ask a human

// Node's fetch() otherwise waits forever on a hung server.
const FETCH_TIMEOUT_MS = 30000;
// No single cinema may hold up the rest of the day.
const SCRAPER_TIMEOUT_MS = 120000;

const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const tmdbInFlight = new Map();  // cache key -> in-flight Promise
const needsReview = [];          // titles for a human to check

const STARTED_AT = new Date().toISOString();

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchWithTimeout(url, options = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  return fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
}

async function fetchWithRetry(url, options = {}, attempts = 3) {
  for (let i = 1; ; i++) {
    try {
      const response = await fetchWithTimeout(url, options);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response;
    } catch (e) {
      if (i >= attempts) throw e;
      await sleep(2000 * i);
    }
  }
}

function readJson(file, fallback) {
  const full = path.join(DATA_DIR, file);
  return fs.existsSync(full) ? JSON.parse(fs.readFileSync(full, 'utf8')) : fallback;
}

function writeJson(file, value) {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUTPUT_DIR, file), JSON.stringify(value, null, 2));
}

// Film details saved by earlier runs. Old ones are only used if TMDB fails.
const { fresh: tmdbCache, old: tmdbOld } = sortSavedFilms(readJson('tmdb-cache.json', {}));
const lookups = { ok: 0, failed: 0, failedInARow: 0 };
const tmdbOverrides = readJson('tmdb-overrides.json', {});
const titleRules = loadTitleRules();
console.log(`TMDB cache: ${tmdbCache.size} fresh entries, ${tmdbOld.size} due for a refresh`);

// Standardise time to format "H:MMam" or "H:MMpm" (e.g., "2:30pm", "10:00am")
function standardiseTime(timeStr) {
  if (!timeStr || timeStr.toLowerCase().includes('see website')) return timeStr;
  
  let hours, mins;
  
  // 12-hour format: "10:30 AM", "2:15pm"
  const match12 = timeStr.match(/^(\d{1,2}):(\d{2})\s*(am|pm)$/i);
  if (match12) {
    hours = parseInt(match12[1], 10);
    mins = parseInt(match12[2], 10);
    const period = match12[3].toLowerCase();
    return `${hours}:${mins.toString().padStart(2, '0')}${period}`;
  }
  
  // Try 12-hour format without minutes: "2pm", "10am"
  const match12noMins = timeStr.match(/^(\d{1,2})\s*(am|pm)$/i);
  if (match12noMins) {
    hours = parseInt(match12noMins[1], 10);
    const period = match12noMins[2].toLowerCase();
    return `${hours}:00${period}`;
  }
  
  // Try 24-hour format: "14:35", "9:00"
  const match24 = timeStr.match(/^(\d{1,2}):(\d{2})$/);
  if (match24) {
    hours = parseInt(match24[1], 10);
    mins = parseInt(match24[2], 10);
    
    const period = hours >= 12 ? 'pm' : 'am';
    const hour12 = hours === 0 ? 12 : hours > 12 ? hours - 12 : hours;
    return `${hour12}:${mins.toString().padStart(2, '0')}${period}`;
  }
  
  // Return original if no match
  return timeStr;
}

// ----------------------------------------------------------------------------
// TMDB lookup for a clean title. `context` = { cinema, rawTitle, year }.
// Anything uncertain is added to needsReview.
// ----------------------------------------------------------------------------
const NO_MATCH = {
  overview: null, posterPath: null, rating: null,
  year: null, runtime: null, trailerUrl: null, tmdbId: null
};

async function fetchTMDB(title, context = {}) {
  const { review, failed, ...film } = await findFilm(title, context);
  if (review) pushReview({ ...review, cinema: context.cinema, scrapedTitle: context.rawTitle, listingUrl: context.listingUrl });
  return film;
}

// The lookup itself, with a `review` note when the match is uncertain.
async function findFilm(title, context = {}) {
  if (!TMDB_API_KEY) return NO_MATCH;
  const override = findOverride(tmdbOverrides, title, context);
  if (override === false) return NO_MATCH; // marked "not a film"
  const overrideId = override && (override.id || override);
  const key = title.toLowerCase() + (context.year ? ` (${context.year})` : '');

  let result = tmdbCache.get(key);
  if (!result || (override && result.tmdbId !== overrideId)) {
    // The days scrape in parallel, so share one lookup per film between them.
    if (!tmdbInFlight.has(key)) {
      const lookup = askTMDB(() => override ? fetchByOverride(title, override) : searchTMDB(title, context))
        .catch(e => {
          const old = tmdbOld.get(key);
          const usable = old && (!override || old.tmdbId === overrideId);
          console.error(`  TMDB lookup failed for "${title}": ${e.message}${usable ? '. Using the details from last time' : ''}`);
          return usable ? old : { ...NO_MATCH, failed: true };
        })
        .finally(() => tmdbInFlight.delete(key));
      tmdbInFlight.set(key, lookup);
    }
    result = await tmdbInFlight.get(key);
    if (result.tmdbId && result !== tmdbOld.get(key)) tmdbCache.set(key, result);
  }
  if (!override) return result;
  const { review, ...film } = result; // a manual fix has settled it
  return film;
}

// Keeps count of how TMDB is doing. Once it's clearly down, fails straight away:
// waiting on every film would run the whole job out of time.
async function askTMDB(ask) {
  if (lookups.failedInARow >= TMDB_GIVE_UP_AFTER) {
    lookups.failed++;
    throw new Error('TMDB is down');
  }
  try {
    const result = await ask();
    lookups.ok++;
    lookups.failedInARow = 0;
    return result;
  } catch (e) {
    lookups.failed++;
    lookups.failedInARow++;
    throw e;
  }
}

async function searchTMDB(title, context) {
  const found = new Map(); // tmdb id -> { candidate, why, score, rank }
  const variants = generateQueryVariants(title);

  for (const { q, why } of variants) {
    const response = await fetchWithRetry(
      `${TMDB_BASE}/search/movie?api_key=${TMDB_API_KEY}&query=${encodeURIComponent(q)}`);
    const { results = [] } = await response.json();
    for (const candidate of results.slice(0, 10)) {
      if (found.has(candidate.id)) continue;
      found.set(candidate.id, { candidate, why, ...scoreCandidate(candidate, title, context.year) });
    }
    if ([...found.values()].some(f => f.score === 1)) break;
  }

  const ranked = [...found.values()].sort((a, b) => b.rank - a.rank);
  const [best, second] = ranked;

  let category = null;
  if (!best) category = 'no-results';
  else if (best.score < SCORE_FLOOR) category = 'no-match';
  else if (best.score < SCORE_OK) category = 'low-confidence';
  else if (second && best.rank - second.rank < AMBIGUOUS_GAP) category = 'ambiguous';

  const review = category && {
    canonicalTitle: title,
    category,
    score: best ? round(best.score) : 0,
    topCandidates: ranked.slice(0, 3).map(r => ({
      tmdbId: r.candidate.id,
      title: r.candidate.title,
      year: (r.candidate.release_date || '').substring(0, 4) || null,
      score: round(r.score),
      viaVariant: r.why,
      url: `https://www.themoviedb.org/movie/${r.candidate.id}`
    }))
  };

  if (!best || best.score < SCORE_FLOOR) return { ...NO_MATCH, review };
  const details = await fetchDetails('movie', best.candidate.id);
  return { ...details, ...(review && { review }) };
}

function fetchByOverride(title, override) {
  console.log(`  TMDB override: "${title}"`);
  return fetchDetails(override.type === 'tv' ? 'tv' : 'movie', override.id || override);
}

async function fetchDetails(mediaType, id) {
  const response = await fetchWithRetry(
    `${TMDB_BASE}/${mediaType}/${id}?api_key=${TMDB_API_KEY}&append_to_response=videos`);
  const item = await response.json();
  const released = item.release_date || item.first_air_date;
  return {
    title: item.title || item.name,
    overview: item.overview || null,
    posterPath: item.poster_path ? `https://image.tmdb.org/t/p/w300${item.poster_path}` : null,
    rating: item.vote_average || null,
    year: released ? released.substring(0, 4) : null,
    runtime: item.runtime || item.episode_run_time?.[0] || null,
    trailerUrl: findTrailer(item.videos),
    tmdbId: item.id,
    fetchedAt: new Date().toISOString()
  };
}

function findTrailer(videos) {
  if (!videos || !videos.results) return null;
  const t = videos.results.find(v =>
    v.site === 'YouTube' && (v.type === 'Trailer' || v.type === 'Teaser')
  );
  return t ? `https://www.youtube.com/watch?v=${t.key}` : null;
}

function pushReview(entry) {
  // One entry per film, not one per cinema per day.
  const key = e => `${e.canonicalTitle.toLowerCase()}|${e.category}`;
  if (!needsReview.some(r => key(r) === key(entry))) needsReview.push(entry);
}

function round(n) {
  return Math.round(n * 100) / 100;
}

// ============================================================================
// DATE UTILITIES
// ============================================================================

// Get Melbourne date string for a given offset (0 = today, 1 = tomorrow)
function getMelbourneDateStr(dayOffset = 0) {
  const now = new Date();
  // Get current Melbourne date parts
  const melbourneFormatter = new Intl.DateTimeFormat('en-CA', { 
    timeZone: 'Australia/Melbourne',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  });
  const [year, month, day] = melbourneFormatter.format(now).split('-').map(Number);
  
  // Create date and add offset
  const targetDate = new Date(year, month - 1, day + dayOffset);
  const y = targetDate.getFullYear();
  const m = String(targetDate.getMonth() + 1).padStart(2, '0');
  const d = String(targetDate.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

// Get formatted display date for a given offset
function getDisplayDate(dayOffset = 0) {
  const dateStr = getMelbourneDateStr(dayOffset);
  const [year, month, day] = dateStr.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  
  return date.toLocaleDateString('en-AU', { 
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
  });
}

// ============================================================================
// SCRAPERS - Each accepts a targetDate parameter (YYYY-MM-DD)
// ============================================================================

// Opens a page and checks it really loaded. An error page, or one without its
// listings, must fail (and be retried) rather than pass for a day with no films.
async function openPage(page, url, { listings, timeout = 60000 } = {}) {
  const response = await page.goto(url, { waitUntil: 'networkidle2', timeout });
  await sleep(3000);
  const status = response?.status();
  if (status >= 400 || (listings && !await page.$(listings))) {
    throw new Error(`page didn't load properly (status ${status}, "${await page.title()}")`);
  }
}

// Some sites list the whole week on one page. Loads it once, the first time any
// day asks, and shares it between them. A failed load is forgotten, so that
// retrying means something.
const weekPages = new Map(); // address -> Promise
function loadOnce(url, load) {
  if (!weekPages.has(url)) {
    weekPages.set(url, load().catch(e => { weekPages.delete(url); throw e; }));
  }
  return weekPages.get(url);
}

// ACMI's calendar, as data: { occurrences: [{ date, occurrences: [event, ...] }, ...] }
// from the given day to about a month on. Days ACMI is closed are left out.
// Anything else means it has changed, which mustn't pass for a day with no films.
async function scrapeACMI(page, targetDate) {
  const url = `https://www.acmi.net.au/whats-on/?what=film&when_start=${targetDate}&when_end=${targetDate}`;
  const response = await fetchWithRetry(`https://admin.acmi.net.au/api/v2/calendar/by-day/?date=${targetDate}`, {
    headers: { 'User-Agent': USER_AGENT }
  });
  const days = (await response.json())?.occurrences;

  const isFilm = o => o.event?.event_type?.name === 'Film';
  const known = Array.isArray(days) &&
    days.every(d => /^\d{4}-\d{2}-\d{2}$/.test(d.date) && Array.isArray(d.occurrences)) &&
    days.flatMap(d => d.occurrences).filter(isFilm)
      .every(o => o.event.title && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(o.start_datetime));
  if (!known) throw new Error("ACMI's calendar isn't in the form expected");
  if (!days.some(d => d.occurrences.some(isFilm))) throw new Error("ACMI's calendar has no films for a month");

  const films = new Map();
  for (const o of days.find(d => d.date === targetDate)?.occurrences.filter(isFilm) || []) {
    const [date, time] = o.start_datetime.split('T'); // already Melbourne time
    if (date !== targetDate) continue;
    const { title, url: path } = o.event;
    if (!films.has(title)) films.set(title, { title, times: [], url: path ? `https://www.acmi.net.au${path}` : url });
    films.get(title).times.push(time.slice(0, 5));
  }
  // Checked above: the calendar is the expected shape and has films within the month,
  // so a day without any is a real gap in the programme, not a broken scraper.
  return { cinema: 'ACMI', url, sessions: [...films.values()], confirmedEmpty: true };
}

// Brunswick and Thornbury have the same owners and the same website. The full
// programme lists every day on one page, so load it once per cinema for the week.
async function loadPictureHouseProgramme(page, url) {
  await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
  // The site sometimes serves its home page (today only) or fills in late.
  // Several day headings with films under them means the programme is there.
  // They must be different days: the home page shows today more than once.
  await page.waitForFunction(() =>
    new Set([...document.querySelectorAll('.text-h6')]
      .filter(h => h.nextElementSibling?.querySelector('.poster-title'))
      .map(h => h.textContent.replace(/\s+/g, ' ').trim())).size >= 3,
  { timeout: 30000, polling: 500 }); // the default polling pauses in background tabs
  await sleep(2000);

  return page.evaluate(() => [...document.querySelectorAll('.text-h6')]
    .filter(h => h.nextElementSibling?.classList.contains('poster-list'))
    .map(h => ({
      heading: h.textContent.replace(/\s+/g, ' ').trim(),
      films: [...h.nextElementSibling.querySelectorAll('.poster-title')].map(titleEl => {
        const card = titleEl.closest('[class*="col-12"]');
        return {
          title: titleEl.textContent.trim(),
          times: [...(card?.querySelectorAll('button.showing div.text-primary') || [])]
            .map(el => el.textContent.trim())
            .filter(t => /^\d{1,2}:\d{2}\s*(AM|PM)$/i.test(t)),
          url: card?.querySelector('a[href*="/movie/"]')?.href || location.href
        };
      }).filter(f => f.times.length)
    })));
}

async function scrapePictureHouse(page, targetDate, cinema, url) {
  const programme = await loadOnce(url, () => loadPictureHouseProgramme(page, url));

  // Day headings read "Today Sat, Dec 12, 2026" or "Mon, Dec 14, 2026"
  const [year, month, day] = targetDate.split('-').map(Number);
  const heading = new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('en-US', {
    timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric'
  });
  const sessions = programme.filter(d => d.heading.includes(heading)).flatMap(d => d.films);
  return { cinema, url, sessions };
}

async function scrapeBrunswickPictureHouse(page, targetDate) {
  return scrapePictureHouse(page, targetDate, 'Brunswick Picture House',
    'https://www.brunswickpicturehouse.com.au/full-programme/');
}

async function scrapeThornburyPictureHouse(page, targetDate) {
  return scrapePictureHouse(page, targetDate, 'Thornbury Picture House',
    'https://www.thornburypicturehouse.com.au/full-programme/');
}

async function scrapeEclipse(page, targetDate) {
  const url = 'https://eclipse-cinema.com.au/session-time/';

  const films = await loadOnce(url, async () => {
    await openPage(page, url, { listings: '[class*="veezi-f-date-"]', timeout: 90000 });
    return page.evaluate(() => [...document.querySelectorAll('[class*="veezi-f-date-"]')].map(entry => ({
      title: entry.querySelector('.veezi-filter-film-title')?.textContent.trim(),
      sessions: [...entry.querySelectorAll('a.veezi-time, p.veezi-soldout')].map(el => ({
        day: el.className, // ends with the day, like "veezi-time-ST00000570-Sat-19-Dec"
        time: (el.querySelector('p') || el).textContent.trim()
      }))
    })));
  });

  const [year, month, day] = targetDate.split('-').map(Number);
  const part = options => new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('en-US', { timeZone: 'UTC', ...options });
  const label = `-${part({ weekday: 'short' })}-${String(day).padStart(2, '0')}-${part({ month: 'short' })}`;

  const sessions = films.map(({ title, sessions }) => ({
    title,
    times: sessions.filter(s => s.day.includes(label) && /^\d{1,2}:\d{2}$/.test(s.time)).map(s => s.time),
    url
  })).filter(f => f.title && f.times.length);
  return { cinema: 'Eclipse Cinema', url, sessions };
}

// Cinema Nova has a page for each date, addressed by when that day starts in
// Melbourne. It says the date at the top and again on every film.
async function scrapeCinemaNova(page, targetDate) {
  const midnight = ['+11:00', '+10:00'].map(offset => new Date(`${targetDate}T00:00:00${offset}`))
    .find(d => d.toLocaleTimeString('en-GB', { timeZone: 'Australia/Melbourne' }) === '00:00:00');
  const url = `https://www.cinemanova.com.au/films-by-date-${midnight / 1000}`;
  await openPage(page, url);

  const { heading, films } = await page.evaluate(() => ({
    heading: [...document.querySelectorAll('h3')].map(h => h.textContent.trim()).find(t => /^Films showing/i.test(t)),
    films: [...document.querySelectorAll('.movie-area')].map(film => ({
      title: film.querySelector('.film-title')?.textContent.trim(),
      url: film.querySelector('.film-title')?.href,
      days: [...film.querySelectorAll('.start-times')].map(day => ({
        date: day.querySelector('.start-times-date')?.textContent.trim(),
        times: [...day.querySelectorAll('.showtime')].map(a => a.querySelector('p')?.textContent.trim())
      }))
    }))
  }));

  // Dates read "Wednesday, 16th December"
  const day = Number(targetDate.slice(8));
  const part = options => midnight.toLocaleDateString('en-AU', { timeZone: 'Australia/Melbourne', ...options });
  const isTarget = text => new RegExp(`\\b${part({ weekday: 'long' })},? ${day}(?:st|nd|rd|th) ${part({ month: 'long' })}\\b`, 'i').test(text);
  if (!isTarget(heading)) throw new Error(`asked for ${targetDate} but the page says "${heading}"`);

  const sessions = films.map(({ title, url, days }) => ({
    title,
    url,
    times: days.filter(d => isTarget(d.date)).flatMap(d => d.times).filter(t => /^\d{1,2}:\d{2}$/.test(t))
  })).filter(f => f.title && f.times.length);
  // Today's films stay on the page without times once they've all started
  if (films.length && !sessions.length && targetDate > getMelbourneDateStr(0)) {
    throw new Error(`no times found for any of ${films.length} films`);
  }
  return { cinema: 'Cinema Nova', url, sessions };
}

async function scrapeLido(page, targetDate) {
  const base = 'https://www.lidocinemas.com.au/now-showing';
  const url = targetDate === getMelbourneDateStr(0) ? base : `${base}/${targetDate}`;

  await openPage(page, url, { listings: 'a[href^="/now-showing"]' });

  // The row of days marks the one being shown. A day that isn't in the row has
  // no sessions, and the page falls back to "All Films"
  const day = await page.evaluate(path => {
    const links = [...document.querySelectorAll('a.btn-primary[href^="/now-showing"]')];
    if (!links.some(a => a.classList.contains('Selected'))) return 'unknown';
    const link = links.find(a => a.getAttribute('href') === path);
    return !link ? 'missing' : link.classList.contains('Selected') ? 'selected' : 'not selected';
  }, new URL(url).pathname);
  if (day === 'missing') return { cinema: 'Lido Cinemas', url, sessions: [] };
  if (day !== 'selected') throw new Error(`asked for ${targetDate} but the page doesn't show it as the day selected`);

  const sessions = await page.evaluate(() =>
    [...document.querySelectorAll('a.sessions-link[data-name]')].map(link => ({
      title: link.dataset.name,
      times: [link.querySelector('.Time')?.textContent.trim()].filter(Boolean),
      url: link.href, // tickets
      filmPage: link.closest('.Stack')?.querySelector('a[href^="/movies/"]')?.href
    })).filter(s => s.times.length));

  return { cinema: 'Lido Cinemas', url, sessions };
}

async function scrapeHoyts(page, targetDate) {
  const url = 'https://www.hoyts.com.au/cinemas/melbourne-central';
  
  await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
  await sleep(5000);
  
  // Build the date label to click
  const [year, month, day] = targetDate.split('-').map(Number);
  const targetDateObj = new Date(year, month - 1, day);
  const today = new Date();
  const melbourneToday = new Date(today.toLocaleString('en-US', { timeZone: 'Australia/Melbourne' }));
  melbourneToday.setHours(0, 0, 0, 0);
  
  const diffDays = Math.round((targetDateObj - melbourneToday) / (1000 * 60 * 60 * 24));
  
  let dateLabel;
  if (diffDays === 0) {
    dateLabel = 'Today';
  } else if (diffDays === 1) {
    dateLabel = 'Tomorrow';
  } else {
    // Format: "Wed 7 Jan"
    const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    dateLabel = `${dayNames[targetDateObj.getDay()]} ${day} ${monthNames[month - 1]}`;
  }

  // Select the day and confirm it took. A click before the page is ready is
  // ignored, and reading on regardless would list today's films on another day.
  await page.waitForSelector('.date-slide__link', { timeout: 20000 });
  const selectDate = () => page.evaluate((label) => {
    const link = [...document.querySelectorAll('.date-slide__link')].find(l => l.textContent.trim() === label);
    if (!link) return 'missing';
    if (link.classList.contains('is-selected')) return 'selected';
    link.click();
    return 'clicked';
  }, dateLabel);

  let state = await selectDate();
  if (state === 'missing') return { cinema: 'Hoyts Melbourne Central', url, sessions: [] };
  for (let i = 0; i < 5 && state !== 'selected'; i++) {
    await sleep(2000);
    state = await selectDate();
  }
  await sleep(1000);
  if (await selectDate() !== 'selected') throw new Error(`could not select ${dateLabel}`);
  
  // Wait for the movies list to appear
  await page.waitForSelector('li.movies-list__item', { timeout: 20000 });
  
  const films = await page.evaluate(() => {
    const items = [];
    
    // Each movie is in li.movies-list__item
    document.querySelectorAll('li.movies-list__item').forEach(movieItem => {
      const titleLink = movieItem.querySelector('h2.movies-list__heading a.movies-list__link');
      const title = titleLink?.textContent?.trim();
      const movieUrl = titleLink?.href;
      
      if (!title) return;
      
      // Get session times, but skip LUX sessions
      const times = [];
      movieItem.querySelectorAll('.sessions__list .sessions__item').forEach(sessionItem => {
        const luxTag = sessionItem.querySelector('.session__tag--lux');
        if (luxTag) return; // Skip LUX sessions
        
        const timeEl = sessionItem.querySelector('.session__time');
        const time = timeEl?.textContent?.trim();
        if (time) {
          times.push(time);
        }
      });
      
      if (times.length > 0) {
        items.push({
          title,
          times,
          url: movieUrl || 'https://www.hoyts.com.au/cinemas/melbourne-central'
        });
      }
    });
    
    return items;
  });
  
  return { cinema: 'Hoyts Melbourne Central', url, sessions: films, note: 'Lux sessions not listed' };
}

// The Astor loads sessions ten at a time. Fetched once and shared by every day.
let astorPages = null;
async function loadAstorPages() {
  const PAGE_SIZE = 10;
  let html = '';
  for (let offset = 0; offset < 60; offset += PAGE_SIZE) {
    const response = await fetchWithRetry('https://www.astortheatre.net.au/wp-admin/admin-ajax.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': USER_AGENT },
      body: `action=get_frontpage_sessions&offset=${offset}`
    });
    const chunk = await response.text();
    if (!/movie_preview/.test(chunk)) break;
    html += chunk;
  }
  if (!html) throw new Error('no sessions returned');
  return html;
}

async function scrapeAstor(page, targetDate) {
  const url = 'https://www.astortheatre.net.au/';
  astorPages = astorPages || loadAstorPages().catch(e => { astorPages = null; throw e; });
  const html = await astorPages;

  // Each session links to a page named after its date, like /sessions/2026-12-14-000.
  // Its label says "Today at 7pm", but is still yesterday's for a while after midnight
  const sessions = [];
  const blocks = html.split(/<div[^>]*class="[^"]*movie_preview[^"]*session/i).slice(1);
  if (!blocks.some(b => /\/sessions\/\d{4}-\d{2}-\d{2}/.test(b))) throw new Error('no dates on any session');
  for (const block of blocks) {
    if (!block.includes(`/sessions/${targetDate}`)) continue;
    const time = block.match(/\bat\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm))/i)?.[1].toLowerCase();
    if (!time) continue;

    const films = new Map(); // title -> url
    for (const [, href, text] of block.matchAll(/<a[^>]*href="([^"]*\/films\/[^"]*)"[^>]*>([^<]+)/gi)) {
      const title = text.replace(/\s*\[.*?\]\s*$/, '').trim(); // "[PG]"
      if (title && !films.has(title)) films.set(title, href);
    }
    if (films.size === 0) continue;

    const titles = [...films.keys()];
    const isDouble = /double\s*feature/i.test(block) && titles.length >= 2;
    sessions.push({
      title: isDouble ? titles.join(' + ') : titles[0],
      times: [time],
      url: films.get(titles[0]),
      ...(isDouble && { isDoubleFeature: true, filmTitles: titles })
    });
  }
  return { cinema: 'The Astor Theatre', url, sessions };
}

async function scrapePalaceComo(page, targetDate) {
  return scrapePalaceFromNextData(
    page,
    targetDate,
    'Palace Como',
    'https://www.palacecinemas.com.au/cinemas/palace-cinema-como'
  );
}

async function scrapePalaceKino(page, targetDate) {
  return scrapePalaceFromNextData(
    page,
    targetDate,
    'Palace Kino',
    'https://www.palacecinemas.com.au/cinemas/the-kino-melbourne'
  );
}

async function scrapePalaceWestgarth(page, targetDate) {
  return scrapePalaceFromNextData(
    page,
    targetDate,
    'Palace Westgarth',
    'https://www.palacecinemas.com.au/cinemas/palace-westgarth'
  );
}

async function scrapePentridge(page, targetDate) {
  return scrapePalaceFromNextData(
    page,
    targetDate,
    'Pentridge Cinema',
    'https://www.palacecinemas.com.au/cinemas/pentridge-cinema'
  );
}

// Palace's pages carry every session as data, for the whole week and beyond
async function scrapePalaceFromNextData(page, targetDate, cinemaName, url) {
  const { cinemaId, movies } = await loadOnce(url, async () => {
    await openPage(page, url, { listings: '#__NEXT_DATA__' });
    const data = await page.evaluate(() => {
      const { cinema, sessions } = JSON.parse(document.getElementById('__NEXT_DATA__').textContent).props.pageProps;
      return { cinemaId: cinema?.cinemaId, movies: sessions };
    });
    if (!data.cinemaId || !data.movies?.length) throw new Error('no films on the page for any day');
    return data;
  });

  const sessions = movies.map(movie => ({
    title: movie.title,
    // "2026-01-01T10:00:00.000Z" means 10:00am in Melbourne, whatever the Z says
    times: (movie.sessions || [])
      .filter(s => s.cinemaId === cinemaId && s.date?.startsWith(targetDate))
      .map(s => s.date.slice(11, 16)),
    url: `https://www.palacecinemas.com.au/movies/${movie.slug}`
  })).filter(f => f.title && f.times.length);
  return { cinema: cinemaName, url, sessions };
}

async function scrapeSunTheatre(page, targetDate) {
  const url = 'https://suntheatre.com.au/now-playing/';

  const films = await loadOnce(url, async () => {
    await openPage(page, url, { listings: '.wpcinema_allshowing_movie' });
    return page.evaluate(() => {
      const ownText = el => [...(el?.childNodes || [])].filter(n => n.nodeType === Node.TEXT_NODE).map(n => n.textContent).join('').trim();
      const FILM = '.wpcinema_allshowing_movie';
      return [...document.querySelectorAll(FILM)].map(film => {
        // Films end up nested inside the one before, so only take what's this film's own
        const own = selector => [...film.querySelectorAll(selector)].filter(el => el.closest(FILM) === film);
        const link = own('.movietitle a')[0];
        return {
          title: ownText(link), // without the rating, which is in a tag of its own
          url: link?.getAttribute('href') || '',
          days: own('.wpc-sessions .wpc-session-wrap').map(wrap => ({
            label: wrap.querySelector('.wpc-movie-label')?.textContent.trim() || '',
            // A time is in a link, or straight in the tag once it's closed. Icons can follow it
            times: [...wrap.querySelectorAll('.wpc-session-times span[class^="wpcinema_session"]')]
              .map(el => (el.querySelector('a') || el).childNodes[0]?.textContent.trim() || '')
          }))
        };
      });
    });
  });

  // Days read "Wed 31st Dec 2025:"
  const [year, month, day] = targetDate.split('-').map(Number);
  const part = options => new Date(Date.UTC(year, month - 1, day)).toLocaleDateString('en-US', { timeZone: 'UTC', ...options });
  const label = new RegExp(`^${part({ weekday: 'short' })} ${day}(?:st|nd|rd|th) ${part({ month: 'short' })}\\b`);

  const sessions = films.map(({ title, url, days }) => ({
    title,
    url,
    times: days.filter(d => label.test(d.label)).flatMap(d => d.times).filter(t => /^\d{1,2}:\d{2}(am|pm)$/i.test(t))
  })).filter(f => f.title && f.times.length);
  return { cinema: 'Sun Theatre', url, sessions };
}

// IMAX's site loads each day's sessions as data when its date tab is clicked.
// Open the page, click the tab, and read what the page receives.
async function scrapeImax(page, targetDate) {
  const url = 'https://web.imaxmelbourne.com.au/sites/IMAX-Melbourne/IMAX';
  const isShowtimes = r => r.request().method() === 'GET' && /\/showtimes\/by-business-date\//.test(r.url());

  const firstDay = page.waitForResponse(isShowtimes, { timeout: 45000 });
  firstDay.catch(() => {}); // if goto fails first, that error is the one to report
  await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
  let data = await (await firstDay).json(); // whichever day is next showing

  if (data.businessDate !== targetDate) {
    // The row of days can take a moment. A day that isn't in it has no sessions
    await page.waitForSelector('[role="tab"][data-key]', { timeout: 20000 });
    const tab = await page.$(`[role="tab"][data-key="${targetDate}"]`);
    if (!tab) return { cinema: 'Imax Melbourne', url, sessions: [] };
    const response = page.waitForResponse(r => isShowtimes(r) && r.url().includes(targetDate), { timeout: 20000 });
    response.catch(() => {});
    await tab.evaluate(el => el.click());
    data = await (await response).json();
  }
  if (data.businessDate !== targetDate) throw new Error(`asked for ${targetDate} but got ${data.businessDate}`);

  const films = new Map(data.relatedData.films.map(f => [f.id, f]));
  const attributes = new Map(data.relatedData.attributes.map(a => [a.id, a.name.text]));
  const sessions = data.showtimes.map(show => {
    const film = films.get(show.filmId);
    const names = show.attributeIds.map(id => attributes.get(id));
    const tags = [];
    if (names.includes('IMAX70MM')) tags.push('IMAX', '70mm');
    if (names.includes('3D')) tags.push('3D');
    return {
      title: film.title.text,
      tags,
      times: [show.schedule.startsAt.slice(11, 16)],
      url: `https://web.imaxmelbourne.com.au/films/${encodeURIComponent(film.title.text.replace(/\W+/g, '-'))}/${film.id}`
    };
  });
  return { cinema: 'Imax Melbourne', url, sessions };
}

async function scrapeCoburgDriveIn(page, targetDate) {
  const url = 'https://www.flicks.com.au/cinema/village-cinemas-coburg-drive-in/';
  
  await openPage(page, url, { listings: '.times-calendar__el' });

  // Parse target date to find the right tab to click
  const [year, month, day] = targetDate.split('-').map(Number);
  
  // Click on the date tab to load that day's sessions
  // The tab buttons contain spans with day, date, month
  const clicked = await page.evaluate((targetDay, targetMonth) => {
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const targetMonthName = monthNames[targetMonth - 1];
    
    const tabs = document.querySelectorAll('.times-calendar__el');
    for (const tab of tabs) {
      const dateEl = tab.querySelector('.times-calendar__el__date');
      const monthEl = tab.querySelector('.times-calendar__el__month');
      
      const tabDate = dateEl?.textContent?.trim();
      const tabMonth = monthEl?.textContent?.trim();
      
      if (tabDate === String(targetDay) && tabMonth === targetMonthName) {
        const btn = tab.querySelector('button');
        if (btn) {
          btn.click();
          return `Clicked tab for ${tabDate} ${tabMonth}`;
        }
      }
    }
    return 'No matching tab found';
  }, day, month);
  
  if (clicked === 'No matching tab found') return { cinema: 'Coburg Drive-In', url, sessions: [] };

  // The films appear before their times do, so wait for the times themselves
  await page.waitForFunction(date =>
    document.querySelector(`.timetable__day[data-date="${date}"] .times-calendar-times__el__time`),
  { timeout: 20000, polling: 500 }, targetDate);
  await sleep(1000);

  // Now extract the films for the target date
  const films = await page.evaluate((targetDate) => {
    const items = [];
    
    // Find the timetable__day div with matching data-date
    const dayDiv = document.querySelector(`.timetable__day[data-date="${targetDate}"]`);

    // Get all movie articles in this day
    const articles = dayDiv.querySelectorAll('article.timetable__article');
    
    articles.forEach(article => {
      // Get title from h3.cinema-times__movie-title
      const titleEl = article.querySelector('h3.cinema-times__movie-title');
      const title = titleEl?.textContent?.trim();
      if (!title) return;
      
      // Get times from span.times-calendar-times__el__time
      const times = [];
      article.querySelectorAll('.times-calendar-times__el__time').forEach(timeEl => {
        const time = timeEl.textContent?.trim();
        if (time) times.push(time);
      });
      
      if (times.length > 0) {
        items.push({
          title,
          times,
          url: 'https://villagecinemas.com.au/cinemas/coburg-drive-in'
        });
      }
    });
    
    return items;
  }, targetDate);

  return { cinema: 'Coburg Drive-In', url: 'https://villagecinemas.com.au/cinemas/coburg-drive-in', sessions: films };
}

// ============================================================================
// ENRICHMENT: clean titles, tags, TMDB details
// ============================================================================

// A title naming two films, when both are real films and the whole isn't one:
// "Romeo + Juliet" stays whole. Returns the two titles, or null.
async function findDoubleFeature(rawTitle) {
  // Without the extras first, so "Westgate + Q&A" isn't a double
  const parsed = parseTitle(rawTitle, titleRules);
  const titles = splitDoubleFeature(rawTitle);
  if (!titles || !(splitDoubleFeature(parsed.title) || parsed.tags.includes('Double feature'))) return null;
  // A manual fix for the whole title wins
  if (findOverride(tmdbOverrides, parsed.title, { rawTitle, year: parsed.year }) !== undefined) return null;

  const [whole, ...halves] = await Promise.all([parsed, ...titles.map(t => parseTitle(t, titleRules))]
    .map(({ title, year }) => findFilm(title, { year })));
  const isFilm = ({ tmdbId, review }) => Boolean(tmdbId) && (!review || review.score >= SCORE_OK);
  if (isFilm(whole) || !halves.every(isFilm)) return null;
  // If the whole couldn't be looked up, it may still be one film, unless both
  // halves are known from an earlier run: the whole would be too
  return !whole.failed || halves.every(f => f.fetchedAt < STARTED_AT) ? titles : null;
}

async function enrichSession(session, cinema) {
  const times = session.times.map(standardiseTime);

  // Double feature: look each film up separately
  const filmTitles = session.filmTitles || await findDoubleFeature(session.title);
  if (filmTitles) {
    const films = [];
    const tags = [...(session.tags || [])];
    for (const raw of filmTitles) {
      const parsed = parseTitle(raw, titleRules);
      tags.push(...parsed.tags);
      const tmdb = await lookup(parsed, raw, cinema, session);
      films.push({ ...tmdb, title: displayTitle(parsed.title, tmdb.title) });
    }
    const ratings = films.map(f => f.rating).filter(Boolean);
    const runtime = films.reduce((sum, f) => sum + (f.runtime || 0), 0);
    return {
      title: films.map(f => f.title).join(' + '),
      tags: [...new Set(tags)],
      times,
      url: session.url,
      isDoubleFeature: true,
      films: films.map(({ fetchedAt, ...film }) => film),
      posterPath: films[0].posterPath,
      overview: films[0].overview,
      year: films[0].year,
      runtime: runtime || null,
      rating: ratings.length ? ratings.reduce((a, b) => a + b) / ratings.length : null,
      trailerUrl: films.find(f => f.trailerUrl)?.trailerUrl || null
    };
  }

  const parsed = parseTitle(session.title, titleRules);
  const tmdb = await lookup(parsed, session.title, cinema, session);
  return {
    title: displayTitle(parsed.title, tmdb.title),
    tags: [...new Set([...parsed.tags, ...(session.tags || [])])],
    times,
    url: session.url,
    overview: tmdb.overview,
    posterPath: tmdb.posterPath,
    rating: tmdb.rating,
    year: tmdb.year || parsed.year,
    runtime: tmdb.runtime,
    trailerUrl: tmdb.trailerUrl
  };
}

function lookup(parsed, rawTitle, cinema, session) {
  const listingUrl = session.filmPage || session.url; // the cinema's own page, for the "Films to check" list
  if (parsed.unknownPrefix) {
    pushReview({
      scrapedTitle: rawTitle,
      canonicalTitle: parsed.title,
      cinema,
      listingUrl,
      category: 'unknown-prefix',
      prefix: parsed.unknownPrefix,
      suggestedFix: `Add "${parsed.unknownPrefix.replace(/\d+$/, '')}" and the festival's name to data/title-rules.json.`
    });
  }
  return fetchTMDB(parsed.title, { cinema, rawTitle, listingUrl, year: parsed.year });
}

// ============================================================================
// MAIN
// ============================================================================

const SCRAPERS = [
  ['ACMI', scrapeACMI, 'https://www.acmi.net.au/whats-on/'],
  ['Brunswick Picture House', scrapeBrunswickPictureHouse, 'https://www.brunswickpicturehouse.com.au/'],
  ['Thornbury Picture House', scrapeThornburyPictureHouse, 'https://www.thornburypicturehouse.com.au/'],
  ['Eclipse Cinema', scrapeEclipse, 'https://eclipse-cinema.com.au/session-time/'],
  ['Cinema Nova', scrapeCinemaNova, 'https://www.cinemanova.com.au/'],
  ['Lido Cinemas', scrapeLido, 'https://www.lidocinemas.com.au/now-showing'],
  ['Hoyts Melbourne Central', scrapeHoyts, 'https://www.hoyts.com.au/cinemas/melbourne-central'],
  ['The Astor Theatre', scrapeAstor, 'https://www.astortheatre.net.au/'],
  ['Palace Como', scrapePalaceComo, 'https://www.palacecinemas.com.au/cinemas/palace-cinema-como'],
  ['Palace Kino', scrapePalaceKino, 'https://www.palacecinemas.com.au/cinemas/the-kino-melbourne'],
  ['Palace Westgarth', scrapePalaceWestgarth, 'https://www.palacecinemas.com.au/cinemas/palace-westgarth'],
  ['Pentridge Cinema', scrapePentridge, 'https://www.palacecinemas.com.au/cinemas/pentridge-cinema'],
  ['Imax Melbourne', scrapeImax, 'https://web.imaxmelbourne.com.au/'],
  ['Sun Theatre', scrapeSunTheatre, 'https://suntheatre.com.au/now-playing/'],
  ['Coburg Drive-In', scrapeCoburgDriveIn, 'https://villagecinemas.com.au/cinemas/coburg-drive-in']
];

// Runs one cinema for one day on its own tab, with one retry.
async function runScraper(browser, [cinema, scrape, url], targetDate) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    const page = await browser.newPage();
    let timer;
    try {
      await page.setUserAgent(USER_AGENT);
      // GitHub's machines run on UTC, still yesterday until mid-morning here. On
      // that clock a cinema's "Tomorrow" button is our today.
      await page.emulateTimezone('Australia/Melbourne');
      await page.setViewport({ width: 1920, height: 1080 });
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), SCRAPER_TIMEOUT_MS);
      });
      const data = await Promise.race([scrape(page, targetDate), timeout]);
      const sessions = [];
      for (const session of data.sessions) sessions.push(await enrichSession(session, cinema));
      return { ...data, cinema, sessions: mergeSessions(sessions) };
    } catch (e) {
      console.error(`  ${cinema} ${targetDate}: attempt ${attempt} failed: ${e.message}`);
      if (attempt === 1) await sleep(10000); // let a busy site recover
    } finally {
      clearTimeout(timer);
      await page.close().catch(() => {});
    }
  }
  return { cinema, url, sessions: [], failed: true };
}

// Uses an installed browser instead of downloading one. GitHub's machines come
// with Chrome; that download is what used to hang the daily job.
function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
  ];
  const found = candidates.find(c => c && fs.existsSync(c));
  if (!found) throw new Error('No browser found. Install Chrome or set CHROME_PATH.');
  return found;
}

async function main() {
  if (!TMDB_API_KEY && !TEST_MODE) throw new Error('TMDB_API_KEY is not set');
  console.log(`Scraping ${DAYS_TO_SCRAPE} day(s) from ${getDisplayDate(0)}${TMDB_API_KEY ? '' : ' (no TMDB key: posters skipped)'}`);

  const browser = await puppeteer.launch({
    executablePath: findBrowser(),
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });

  let days;
  try {
    days = await Promise.all(Array.from({ length: DAYS_TO_SCRAPE }, async (_, offset) => {
      const dateKey = getMelbourneDateStr(offset);
      const cinemas = [];
      for (const scraper of SCRAPERS) cinemas.push(await runScraper(browser, scraper, dateKey));
      return { date: getDisplayDate(offset), dateKey, cinemas };
    }));
  } finally {
    await browser.close();
  }

  const generatedAt = new Date().toISOString();
  const names = SCRAPERS.map(([name]) => name);
  const broken = applyFallback(days, readJson(OUTPUT_FILENAME, null));

  console.log('\nFilms per day:');
  for (const name of names) {
    const counts = days.map(d => d.cinemas.find(c => c.cinema === name).sessions.length);
    console.log(`  ${name.padEnd(26)}${counts.map(n => String(n).padStart(4)).join('')}${broken.has(name) ? '   <- nothing found' : ''}`);
  }

  // Most cinemas failing at once means we are broken, not them. Keep the old
  // files and fail the job so GitHub emails about it.
  if (broken.size > names.length / 2) {
    throw new Error(`${broken.size} of ${names.length} cinemas returned nothing; keeping existing data`);
  }

  writeJson(OUTPUT_FILENAME, { generatedAt, days });
  writeJson('needs-review.json', { generatedAt, count: needsReview.length, items: needsReview });
  if (!TEST_MODE) {
    writeJson('tmdb-cache.json', Object.fromEntries([...new Map([...tmdbOld, ...tmdbCache])].sort(([a], [b]) => a.localeCompare(b))));
    writeJson('scraper-health.json', updateHealth(readJson('scraper-health.json', null), names, days, generatedAt, lookups));
  }
  console.log(`\nSaved to ${path.relative(process.cwd(), OUTPUT_DIR)}/. ${needsReview.length} title(s) need review.`);
}

main().catch(error => {
  console.error('Fatal error:', error);
  process.exit(1);
});

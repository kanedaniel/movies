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
  
  // Try 12-hour format with space: "10:30 AM", "2:15 PM"
  const match12space = timeStr.match(/^(\d{1,2}):(\d{2})\s*(am|pm)$/i);
  if (match12space) {
    hours = parseInt(match12space[1], 10);
    mins = parseInt(match12space[2], 10);
    const period = match12space[3].toLowerCase();
    return `${hours}:${mins.toString().padStart(2, '0')}${period}`;
  }
  
  // Try 12-hour format without minutes: "2pm", "10am"
  const match12noMins = timeStr.match(/^(\d{1,2})\s*(am|pm)$/i);
  if (match12noMins) {
    hours = parseInt(match12noMins[1], 10);
    const period = match12noMins[2].toLowerCase();
    return `${hours}:00${period}`;
  }
  
  // Try 12-hour format with minutes: "2:30pm", "10:00am"
  const match12 = timeStr.match(/^(\d{1,2}):(\d{2})\s*(am|pm)$/i);
  if (match12) {
    hours = parseInt(match12[1], 10);
    mins = parseInt(match12[2], 10);
    const period = match12[3].toLowerCase();
    return `${hours}:${mins.toString().padStart(2, '0')}${period}`;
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
    })),
    suggestedFix: 'If this is a film, add its TMDB id to data/tmdb-overrides.json.'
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

async function scrapeACMI(page, targetDate) {
  console.log(`Scraping ACMI for ${targetDate}...`);
  const sessions = [];
  
  const apiUrl = `https://admin.acmi.net.au/api/v2/calendar/by-day/?date=${targetDate}`;
  const websiteUrl = `https://www.acmi.net.au/whats-on/?what=film&when_start=${targetDate}&when_end=${targetDate}`;
  
  console.log(`  API URL: ${apiUrl}`);
  
  const response = await fetchWithRetry(apiUrl, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
    }
  });
  
  if (!response.ok) {
    throw new Error(`API returned ${response.status}`);
  }
  
  const json = await response.json();
  
  // Handle both array and object responses
  let data = json;
  if (!Array.isArray(json)) {
    // Try common wrapper keys
    data = json.occurrences || json.data || json.results || json.items || json.events || [];
    console.log(`  Response is object, keys: ${Object.keys(json).join(', ')}`);
  }
  
  if (!Array.isArray(data)) {
    console.log(`  Could not find array in response`);
    return { cinema: 'ACMI', url: websiteUrl, sessions };
  }
  
  console.log(`  Found ${data.length} items in API response`);
  
  // Debug: show first item structure
  if (data.length > 0) {
    const first = data[0];
    console.log(`  First item keys: ${Object.keys(first).join(', ')}`);
  }
  
  // Flatten nested structure - data may be [{date, occurrences: [...]}]
  let items = data;
  if (data.length > 0 && data[0].occurrences && Array.isArray(data[0].occurrences)) {
    // Only take occurrences from target date
    const targetData = data.find(d => d.date === targetDate);
    items = targetData?.occurrences || [];
    console.log(`  Found ${items.length} occurrences for ${targetDate}`);
  }
  
  // Group sessions by film title
  const filmMap = new Map();
  
  for (const item of items) {
    // Check for film type in various places
    const eventType = item.event_type?.name || item.event?.event_type?.name || item.type || '';
    
    // Skip non-films (but if type is unknown/empty, include it)
    if (eventType && eventType !== 'Film') continue;
    
    // Double-check the date matches target
    if (item.start_datetime) {
      const itemDate = item.start_datetime.split('T')[0];
      if (itemDate !== targetDate) continue;
    }
    
    const title = item.event?.title || item.title;
    if (!title) continue;
    
    // Extract time from start_datetime (e.g., "2025-12-30T16:00:00+11:00")
    // Parse directly from the string to avoid timezone conversion
    let time = 'See website';
    if (item.start_datetime) {
      const timeMatch = item.start_datetime.match(/T(\d{2}):(\d{2})/);
      if (timeMatch) {
        const hours = parseInt(timeMatch[1], 10);
        const mins = parseInt(timeMatch[2], 10);
        const ampm = hours >= 12 ? 'pm' : 'am';
        const hour12 = hours % 12 || 12;
        time = mins > 0 ? `${hour12}:${mins.toString().padStart(2, '0')}${ampm}` : `${hour12}${ampm}`;
      }
    }
    
    // Build URL
    const filmUrl = item.event?.url 
      ? `https://www.acmi.net.au${item.event.url}` 
      : websiteUrl;
    
    if (filmMap.has(title)) {
      filmMap.get(title).times.push(time);
    } else {
      filmMap.set(title, {
        title,
        times: [time],
        url: filmUrl
      });
    }
  }
  
  filmMap.forEach(film => sessions.push(film));
  
  console.log(`  Found ${sessions.length} films`);
  
  return { cinema: 'ACMI', url: websiteUrl, sessions };
}

// Brunswick and Thornbury have the same owners and the same website. The full
// programme lists every day on one page, so load it once per cinema for the week.
const pictureHouseProgrammes = new Map(); // programme URL -> Promise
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
  if (!pictureHouseProgrammes.has(url)) {
    pictureHouseProgrammes.set(url, loadPictureHouseProgramme(page, url)
      .catch(e => { pictureHouseProgrammes.delete(url); throw e; }));
  }
  const programme = await pictureHouseProgrammes.get(url);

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
  console.log(`Scraping Eclipse Cinema for ${targetDate}...`);
  const sessions = [];
  const url = 'https://eclipse-cinema.com.au/session-time/';
  
  // Build date string in Eclipse format: "Mon-05-Jan"
  const [year, month, day] = targetDate.split('-').map(Number);
  const targetDateObj = new Date(year, month - 1, day);
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  
  const eclipseDateStr = `${dayNames[targetDateObj.getDay()]}-${String(day).padStart(2, '0')}-${monthNames[month - 1]}`;
  console.log(`  Looking for date class: veezi-f-date-${eclipseDateStr}`);
  
  await openPage(page, url, { listings: '[class*="veezi-f-date-"]', timeout: 90000 });
  
  const films = await page.evaluate((dateStr) => {
    const items = [];
    
    // Find all film entries that have screenings on the target date
    const filmEntries = document.querySelectorAll(`.veezi-f-date-${dateStr}`);
    
    filmEntries.forEach(entry => {
      // Get title
      const titleEl = entry.querySelector('.veezi-filter-film-title');
      const title = titleEl?.textContent?.trim();
      if (!title) return;
      
      // Get times for this specific date
      const times = [];
      const timeLinks = entry.querySelectorAll(`a.veezi-time[class*="-${dateStr}"], p.veezi-soldout[class*="-${dateStr}"]`);
      
      timeLinks.forEach(link => {
        const timeEl = link.querySelector('p') || link;
        const time = timeEl?.textContent?.trim();
        if (time && /^\d{1,2}:\d{2}$/.test(time)) {
          times.push(time);
        }
      });
      
      if (times.length > 0) {
        items.push({
          title,
          times,
          url: 'https://eclipse-cinema.com.au/session-time/'
        });
      }
    });
    
    return items;
  }, eclipseDateStr);
  
  for (const film of films) {
    sessions.push(film);
  }
  
  console.log(`  Found ${sessions.length} films`);
  
  return { cinema: 'Eclipse Cinema', url, sessions };
}

async function scrapeCinemaNova(page, targetDate) {
  console.log(`Scraping Cinema Nova for ${targetDate}...`);
  const sessions = [];
  
  // Build URL based on target date
  const [year, month, day] = targetDate.split('-').map(Number);
  const targetDateObj = new Date(year, month - 1, day);
  const today = new Date();
  const melbourneToday = new Date(today.toLocaleString('en-US', { timeZone: 'Australia/Melbourne' }));
  melbourneToday.setHours(0, 0, 0, 0);
  
  const diffDays = Math.round((targetDateObj - melbourneToday) / (1000 * 60 * 60 * 24));
  
  let daySlug;
  if (diffDays === 0) {
    daySlug = 'today';
  } else {
    // Use lowercase day name (e.g., "monday", "tuesday")
    daySlug = targetDateObj.toLocaleDateString('en-AU', { weekday: 'long' }).toLowerCase();
  }
  
  const url = `https://www.cinemanova.com.au/films-${daySlug}-after-0:00`;
  console.log(`  Using URL: ${url}`);
  
  await openPage(page, url);
  
  // Cinema Nova has a table with time | title format
  const films = await page.evaluate(() => {
    const items = [];
    const filmMap = new Map();
    
    // Find the session table - it has rows with time and title
    const rows = document.querySelectorAll('tr, table tr');
    
    rows.forEach(row => {
      const cells = row.querySelectorAll('td');
      if (cells.length >= 2) {
        // First cell is time link, second is title
        const timeCell = cells[0];
        const titleCell = cells[1];
        
        const timeLink = timeCell.querySelector('a');
        const time = timeLink?.textContent?.trim() || timeCell.textContent?.trim();
        const title = titleCell.textContent?.trim();
        
        // Validate time format
        if (time && title && /^\d{1,2}:\d{2}$/.test(time)) {
          if (filmMap.has(title)) {
            filmMap.get(title).times.push(time);
          } else {
            filmMap.set(title, {
              title,
              times: [time],
              url: `https://www.cinemanova.com.au/films/${title.toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`
            });
          }
        }
      }
    });
    
    // Convert map to array
    filmMap.forEach(film => items.push(film));
    return items;
  });
  
  for (const film of films) {
    sessions.push(film);
  }
  
  console.log(`  Found ${sessions.length} films`);
  
  return { cinema: 'Cinema Nova', url, sessions };
}

async function scrapeLido(page, targetDate) {
  const base = 'https://www.lidocinemas.com.au/now-showing';
  const url = targetDate === getMelbourneDateStr(0) ? base : `${base}/${targetDate}`;

  await openPage(page, url);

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
  console.log(`Scraping Hoyts Melbourne Central for ${targetDate}...`);
  const sessions = [];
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
  
  console.log(`  Looking for date: ${dateLabel}`);
  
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
  if (state === 'missing') return { cinema: 'Hoyts Melbourne Central', url, sessions };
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
  
  for (const film of films) {
    sessions.push(film);
  }
  
  console.log(`  Found ${sessions.length} films`);
  
  return { cinema: 'Hoyts Melbourne Central', url, sessions, note: 'Lux sessions not listed' };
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

  // Sessions read "Today at 7pm", "Tomorrow at 2pm" or "Monday 14th December at 7pm"
  const [year, month, day] = targetDate.split('-').map(Number);
  const date = new Date(year, month - 1, day);
  let label;
  if (targetDate === getMelbourneDateStr(0)) label = 'today';
  else if (targetDate === getMelbourneDateStr(1)) label = 'tomorrow';
  else {
    const weekday = date.toLocaleDateString('en-AU', { weekday: 'long' });
    const monthName = date.toLocaleDateString('en-AU', { month: 'long' });
    label = `${weekday}\\s+${day}(?:st|nd|rd|th)\\s+${monthName}`;
  }
  const timePattern = new RegExp(`${label}\\s+at\\s+(\\d{1,2}(?::\\d{2})?\\s*(?:am|pm))`, 'i');

  const sessions = [];
  for (const block of html.split(/<div[^>]*class="[^"]*movie_preview[^"]*session/i).slice(1)) {
    const time = block.match(timePattern)?.[1].toLowerCase();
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
    'https://www.palacecinemas.com.au/cinemas/palace-cinema-como',
    '155'
  );
}

async function scrapePalaceKino(page, targetDate) {
  return scrapePalaceFromNextData(
    page,
    targetDate,
    'Palace Kino',
    'https://www.palacecinemas.com.au/cinemas/the-kino-melbourne',
    null  // Will auto-detect from page data
  );
}

async function scrapePalaceWestgarth(page, targetDate) {
  return scrapePalaceFromNextData(
    page,
    targetDate,
    'Palace Westgarth',
    'https://www.palacecinemas.com.au/cinemas/palace-westgarth',
    null  // Will auto-detect from page data
  );
}

async function scrapePentridge(page, targetDate) {
  return scrapePalaceFromNextData(
    page,
    targetDate,
    'Pentridge Cinema',
    'https://www.palacecinemas.com.au/cinemas/pentridge-cinema',
    null  // Will auto-detect from page data
  );
}

// Helper function to extract Palace cinema data from __NEXT_DATA__
async function scrapePalaceFromNextData(page, targetDate, cinemaName, url, cinemaId) {
  console.log(`Scraping ${cinemaName} for ${targetDate}...`);
  const sessions = [];
  
  await openPage(page, url);
  
  console.log(`  Looking for date: ${targetDate}`);
  
  const result = await page.evaluate((targetDateStr, cinemaIdParam) => {
    const items = [];
    const debug = { found: false, movieCount: 0, targetSessionCount: 0, cinemaId: null };
    
    // Find __NEXT_DATA__ script tag
    const nextDataScript = document.getElementById('__NEXT_DATA__');
    if (!nextDataScript) {
      return { items, debug, error: 'No __NEXT_DATA__ found' };
    }
    
    try {
      const data = JSON.parse(nextDataScript.textContent);
      
      // Auto-detect cinema ID from the page data if not provided
      const cinemaId = cinemaIdParam || data?.props?.pageProps?.cinema?.cinemaId;
      debug.cinemaId = cinemaId;
      
      if (!cinemaId) {
        return { items, debug, error: 'Could not determine cinema ID' };
      }
      
      const movies = data?.props?.pageProps?.sessions || [];
      debug.found = true;
      debug.movieCount = movies.length;
      
      movies.forEach(movie => {
        const title = movie.title;
        const slug = movie.slug;
        if (!title) return;
        
        // Filter sessions for target date and this cinema
        const targetSessions = (movie.sessions || []).filter(session => {
          // Date is stored as UTC but represents local time
          // e.g., "2026-01-01T10:00:00.000Z" means 10:00am Melbourne time
          const sessionDate = session.date?.substring(0, 10); // Get YYYY-MM-DD
          const matchesCinema = session.cinemaId === cinemaId;
          return sessionDate === targetDateStr && matchesCinema;
        });
        
        if (targetSessions.length > 0) {
          debug.targetSessionCount += targetSessions.length;
          
          // Extract times (the hour:minute from the ISO string)
          const times = targetSessions.map(session => {
            // "2026-01-01T10:00:00.000Z" -> "10:00"
            const timeStr = session.date?.substring(11, 16); // "HH:MM"
            const [hours, minutes] = timeStr.split(':');
            const hour = parseInt(hours, 10);
            const ampm = hour >= 12 ? 'pm' : 'am';
            const hour12 = hour === 0 ? 12 : hour > 12 ? hour - 12 : hour;
            return `${hour12}:${minutes}${ampm}`;
          });
          
          items.push({
            title,
            times,
            url: `https://www.palacecinemas.com.au/movies/${slug}`
          });
        }
      });
    } catch (e) {
      return { items, debug, error: e.message };
    }
    
    return { items, debug };
  }, targetDate, cinemaId);
  
  if (!result.error && !result.debug.movieCount) result.error = 'no films on the page for any day';
  if (result.error) {
    throw new Error(result.error);
  } else {
    console.log(`  Debug - cinemaId: ${result.debug.cinemaId}, movies: ${result.debug.movieCount}, target sessions: ${result.debug.targetSessionCount}`);
  }
  
  for (const film of result.items) {
    sessions.push(film);
  }
  
  console.log(`  Found ${sessions.length} films`);
  
  return { cinema: cinemaName, url, sessions };
}

async function scrapeSunTheatre(page, targetDate) {
  console.log(`Scraping Sun Theatre for ${targetDate}...`);
  const sessions = [];
  const url = 'https://suntheatre.com.au/now-playing/';
  
  // Build date string in Sun Theatre format: "Thu 1st Jan:" (no year, with colon)
  const [year, month, day] = targetDate.split('-').map(Number);
  const targetDateObj = new Date(year, month - 1, day);
  const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const suffix = (day === 1 || day === 21 || day === 31) ? 'st' : 
                 (day === 2 || day === 22) ? 'nd' : 
                 (day === 3 || day === 23) ? 'rd' : 'th';
  const dateStr = `${dayNames[targetDateObj.getDay()]} ${day}${suffix} ${months[month - 1]}:`;
  
  console.log(`  Looking for date: ${dateStr}`);
  
  await openPage(page, url, { listings: '.wpcinema_allshowing_movie' });
  
  const result = await page.evaluate((dateStr) => {
    const items = [];
    const debug = { moviesFound: 0, dateMatches: 0 };
    
    document.querySelectorAll('.wpcinema_allshowing_movie').forEach(movieDiv => {
      debug.moviesFound++;
      
      // Get title
      const titleEl = movieDiv.querySelector('.movietitle a');
      if (!titleEl) return;
      
      // Get text content but exclude the rating span
      let title = '';
      titleEl.childNodes.forEach(node => {
        if (node.nodeType === Node.TEXT_NODE) {
          title += node.textContent;
        }
      });
      title = title.trim();
      if (!title) return;
      
      // Get movie URL
      const movieUrl = titleEl.getAttribute('href') || '';
      
      // Find target date's session wrap - must be inside .wpc-sessions
      const sessionsContainer = movieDiv.querySelector('.wpc-sessions');
      if (!sessionsContainer) return; // Skip items without session times (special events)
      
      const sessionWraps = sessionsContainer.querySelectorAll('.wpc-session-wrap');
      let targetTimes = [];
      let foundDate = false;
      
      sessionWraps.forEach(wrap => {
        const dateLabel = wrap.querySelector('.wpc-movie-label');
        if (!dateLabel) return;
        
        const dateText = dateLabel.textContent?.trim() || '';
        // Check if this matches target date (dateText is like "Wed 31st Dec 2025:")
        if (dateText.startsWith(dateStr)) {
          foundDate = true;
          debug.dateMatches++;
          // Get all times from this wrap ONLY
          const timesDiv = wrap.querySelector('.wpc-session-times');
          if (timesDiv) {
            timesDiv.querySelectorAll('span[class^="wpcinema_session"]').forEach(span => {
              // Time is either in an <a> or directly in the span (if closed)
              const link = span.querySelector('a');
              let timeText = '';
              if (link) {
                // Get just the time, not the category icons
                timeText = link.childNodes[0]?.textContent?.trim() || '';
              } else {
                // Session closed - get text from span
                timeText = span.childNodes[0]?.textContent?.trim() || '';
              }
              if (timeText && /^\d{1,2}:\d{2}(am|pm)$/i.test(timeText)) {
                targetTimes.push(timeText);
              }
            });
          }
        }
      });
      
      // Only add films that have sessions on target date
      if (foundDate && targetTimes.length > 0) {
        items.push({
          title,
          times: targetTimes,
          url: movieUrl
        });
      }
    });
    
    return { items, debug };
  }, dateStr);
  
  console.log(`  Debug: ${result.debug.moviesFound} movies found, ${result.debug.dateMatches} date matches`);
  
  for (const film of result.items) {
    sessions.push(film);
  }
  
  console.log(`  Found ${sessions.length} films`);
  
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
    const tab = await page.$(`[role="tab"][data-key="${targetDate}"]`);
    if (!tab) return { cinema: 'Imax Melbourne', url, sessions: [] };
    const response = page.waitForResponse(r => isShowtimes(r) && r.url().includes(targetDate), { timeout: 20000 });
    response.catch(() => {});
    await tab.evaluate(el => el.click());
    data = await (await response).json();
  }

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
  console.log(`Scraping Coburg Drive-In for ${targetDate}...`);
  const sessions = [];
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
  
  if (clicked === 'No matching tab found') return { cinema: 'Coburg Drive-In', url, sessions };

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
    
    return { items, debug: `Found ${articles.length} articles` };
  }, targetDate);
  

  
  for (const film of films.items) {
    sessions.push(film);
  }
  
  console.log(`  Found ${sessions.length} films`);
  
  
  return { cinema: 'Coburg Drive-In', url: 'https://villagecinemas.com.au/cinemas/coburg-drive-in', sessions };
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

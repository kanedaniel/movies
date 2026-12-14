# damovies.cool

Session times for 15 Melbourne cinemas on one static page. README.md explains how it all fits together. Kane isn't a developer: explain GitHub steps plainly and do them for him once he agrees.

## Design
- Old newspaper movie ads, referenced rather than imitated: one black column holding the starred title sign, the nav box and the listings. Strictly black and white, posters included, with a subtle ink bleed on the title and cinema names, and rough edges on the sign, posters, film boxes, nav box and the lines inside it (the --nibble and --rough-line tokens: small tiled images, not filters, so they stay fast). The black is flat, with a few irregular white flecks (--flecks)
- Posters are printed as fine black specks on paper by printPoster() and speckle(), which balance each poster to its own lights and darks. If that fails, the poster shows in plain high-contrast grey
- index.html holds all the CSS and JS inline; keep it that way for now
- Use the tokens at the top of index.html: --paper, --ink and their variants for colour, --radius (4px) for every corner (the repertory question mark is the one circle), --edge, --band, --strip and --gap-film for spacing
- Fonts: Limelight for the page title only, Libre Franklin for headings, Inter for descriptions, JetBrains Mono for small labels and times
- Nav box: thin lines divide it, nothing inside has its own frame, and whatever is selected is solid black
- Every film box is the same size, with session times under the black bar
- The first script in index.html loads the listings and must not depend on the ones after it (posters, stars, the cinema row's fade). tidyListings() drops anything unusable, so one bad entry can't blank the page
- applyFilters() decides what shows, from the search, cinemas and repertory mode together. Don't hide films anywhere else
- Don't introduce new colours or fonts without asking

## Scraper
- Test scraper changes with `npm run scrape:test` (today only, writes to test-output/, TMDB key optional). Use `SCRAPE_DAYS=7 npm run scrape:test` for a full week, and run it more than once: cinema sites can load slowly and give different results
- Run `npm test` after touching titles or session data
- Tests run before every update, so they must not depend on the files in data/ that the job writes. Never run scripts/update-issues.js or check-site.js locally against the real `gh`
- Never edit data/sessions.json, tmdb-cache.json, needs-review.json or scraper-health.json by hand; the daily job writes them
- A scraper must throw when a page didn't load properly, never return an empty or default day. Publishing today's films under another day is the worst failure
- Where a page says which day it's showing, check it. Where one page lists the whole week, load it through loadOnce() rather than once per day
- Pages are opened on Melbourne time (emulateTimezone), because GitHub's machines run on UTC and cinema sites work out "Today" from the browser's clock. `TZ=UTC npm run scrape:test` imitates them
- Don't use Puppeteer's default waitForFunction polling; it pauses in background tabs. Pass `polling: 500`

## Titles
- "The Holiday", never "Holiday, The". No all caps. Formats, festivals and special screenings become tags, not part of the title
- Add new real-world examples to tests/title-pipeline.test.js

## Going live
- main is the live site. Work on a branch and open a pull request; it runs the tests and a trial scrape. Merge only when Kane says so

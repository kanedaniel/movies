const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const page = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const source = page.match(/    function tidyListings\(data\) \{[\s\S]*?\n    \}\n/)[0];
const tidyListings = new Function(`${source}; return tidyListings;`)();

test('one bad listing is left out without losing the rest', () => {
  const good = { title: 'Alien', times: ['7:00pm'], tags: ['70mm'], rating: 8.1 };
  const { days } = tidyListings({ days: [
    null, { dateKey: 'soon', cinemas: [] },
    { dateKey: '2026-12-14', cinemas: [null, { sessions: [good] }, { cinema: 'Empty' }, { cinema: 'A', sessions: [
      good, null, { title: null, times: ['1:00pm'] },
      { title: 'No times', times: [null] }, { title: 'Odd rating', times: ['1:00pm'], rating: '7.1' }
    ] }] }
  ] });
  assert.equal(days.length, 1);
  assert.deepEqual(days[0].cinemas.map(c => c.cinema), ['Empty', 'A']);
  assert.deepEqual(days[0].cinemas[0].sessions, []);
  const [alien, noTimes, odd, ...rest] = days[0].cinemas[1].sessions;
  assert.deepEqual(alien, good);
  assert.deepEqual(noTimes.times, ['See website']);
  assert.equal(odd.rating, 7.1);
  assert.equal(rest.length, 0);
});

test('the listings come before the decoration, which has scripts of its own', () => {
  const scripts = page.slice(page.indexOf('<body>')).split('<script>').slice(1);
  assert.match(scripts[0], /^    loadSessions\(\);$/m);
  for (const part of ['printPoster', 'spaceStars', 'speckFades']) assert.ok(!scripts[0].includes(`function ${part}(`), part);
});

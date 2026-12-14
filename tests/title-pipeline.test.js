// Tests for title clean-up, using real listings from Melbourne cinemas.
// Pure functions only: no TMDB, no browser. Run with: npm test

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  loadTitleRules, parseTitle, splitDoubleFeature, generateQueryVariants, scoreCandidate, isSameTitle, displayTitle
} = require('../src/title-pipeline');

const rules = loadTitleRules();
const now = new Date('2026-12-12');

// [scraped title, clean title, tags, year]
const CASES = [
  // Articles go at the front
  ['Holiday, The', 'The Holiday'],
  ['Big Heat, the', 'The Big Heat'],
  ['Better Tomorrow, A', 'A Better Tomorrow'],
  ['Story, An', 'An Story'],
  ['DRAMA, THE', 'The Drama'],
  ['Further Mis-Adventures of Cliff Booth, The', 'The Further Mis-Adventures of Cliff Booth'],
  ['Holiday, The (2006)', 'The Holiday', [], '2006'],
  ['Odyssey, The - 70mm', 'The Odyssey', ['70mm']],
  ["They Shoot Horses, Don't They?", "They Shoot Horses, Don't They?"],

  // ALL CAPS
  ['ANATOMY OF A FALL', 'Anatomy of a Fall'],
  ["DISNEY'S HEXED", "Disney's Hexed"],
  ['KIRI AND LOU GO RAAA!', 'Kiri and Lou Go Raaa!'],
  ['TINA ARENA: UNRAVEL ME', 'Tina Arena: Unravel Me'],
  ['THE HUNGER GAMES: SUNRISE ON THE REAPING', 'The Hunger Games: Sunrise on the Reaping'],
  ['STOP! THAT! TRAIN!', 'Stop! That! Train!'],
  ['SPIDER-MAN: BRAND NEW DAY', 'Spider-Man: Brand New Day'],
  ['ROCKY II', 'Rocky II'],
  ['M3GAN', 'M3GAN'],
  ['ZERO A.D.: The Birth of Christ', 'ZERO A.D.: The Birth of Christ'],

  // Formats
  ['DUNE: PART THREE - IMAX 70MM', 'Dune: Part Three', ['IMAX', '70mm']],
  ['DUNE: PART THREE - 4K LASER PRESENTATION', 'Dune: Part Three', ['4K Laser']],
  ['THE ODYSSEY - IMAX 70MM PRESENTATION', 'The Odyssey', ['IMAX', '70mm']],
  ['THE ODYSSEY IN 70MM', 'The Odyssey', ['70mm']],
  ['The Odyssey - 70mm Print', 'The Odyssey', ['70mm']],
  ['ONCE UPON A TIME... IN HOLLYWOOD IN 35MM', 'Once Upon a Time... in Hollywood', ['35mm']],
  ['Malcolm X -35mm', 'Malcolm X', ['35mm']],
  ['THE POLAR EXPRESS 3D', 'The Polar Express', ['3D']],
  ["Singin' in the Rain 4K", "Singin' in the Rain", ['4K']],
  ['Godzilla - 70th Anniversary 4K Remaster', 'Godzilla', ['4K', '70th Anniversary', 'Restored']],

  // Special screenings
  ['Dune: Part Two - Re-issue', 'Dune: Part Two', ['Re-release']],
  ['Disney’s Hexed', "Disney's Hexed"],
  ['Marie Antoinette (20th Anniversary)', 'Marie Antoinette', ['20th Anniversary']],
  ['Shrek 25th Anniversary', 'Shrek', ['25th Anniversary']],
  ["It's A Wonderful Life (1946) - 80th Anniversary", "It's A Wonderful Life", ['80th Anniversary'], '1946'],
  ['Harry Potter and the Philosopher\'s Stone - 25th Anniversary with bonus footage',
    "Harry Potter and the Philosopher's Stone", ['25th Anniversary']],
  ['Top Gun: Maverick (Top Gun Day Re-release)', 'Top Gun: Maverick', ['Re-release']],
  ['The Fox BUBS', 'The Fox', ['Bubs session']],
  ['The Christophers – BUBS', 'The Christophers', ['Bubs session']],
  ['The Invite - Cry Baby', 'The Invite', ['Bubs session']],
  ['Tastes of Africa + Q&A', 'Tastes of Africa', ['Q&A']],
  ['Pelverata – Filmmaker Q&A', 'Pelverata', ['Q&A']],
  ['Duckweed + FILMMAKER Q&A', 'Duckweed', ['Q&A']],
  ['Moulin Rouge! (Rainbow Popcorn presents)', 'Moulin Rouge!', ['Rainbow Popcorn presents']],
  ['Apocalypse Now: Final Cut (1979)', 'Apocalypse Now', ['Final Cut'], '1979'],
  ["Tusk - Director's Cut", 'Tusk', ["Director's Cut"]],
  ['The Happiest Cell (Vietnamese, Eng Sub)', 'The Happiest Cell', ['Eng subs', 'Vietnamese']],
  ['Detective Conan: Fallen Angel of the Highway (Subbed)', 'Detective Conan: Fallen Angel of the Highway', ['Subtitled']],

  // Festivals and strands
  ['GER26 Sound of Falling', 'Sound of Falling', ['German Film Festival']],
  ['GER26 - Goodbye Berlin', 'Goodbye Berlin', ['German Film Festival']],
  ['GER26 22 Laps', '22 Laps', ['German Film Festival']],
  ["GER26 - Das Boot - Director's Cut - 35mm", 'Das Boot', ['German Film Festival', "Director's Cut", '35mm']],
  ['NOR26 The Love That Remains', 'The Love That Remains', ['Nordic Film Festival']],
  ['Nordic Film Festival Closing Night: Persona', 'Persona', ['Nordic Film Festival']],
  ['MIFF 2026: Vertigo - 70mm Print', 'Vertigo', ['MIFF', '70mm']],
  ['FFFA: Demons', 'Demons', ['Fantastic Film Festival']],
  ['BUFF - Ishtar (1987)', 'Ishtar', ['BUFF'], '1987'],
  ['Umbrella Presents: The Love Witch', 'The Love Witch', ['Umbrella presents']],
  ['ACC Presents… Magellan', 'Magellan', ['ACC presents']],
  ['Cult Classix: Crash (1996)', 'Crash', ['Cult Classix'], '1996'],
  ['Cult Classix: The Fall (4K)', 'The Fall', ['Cult Classix', '4K']],
  ['Jodofest: El Topo', 'El Topo', ['Jodofest']],
  ['XYZ27 Some Film', 'Some Film', ['XYZ27']],

  // Real titles that must come through untouched
  ...[
    'Spider-Man: (Brand New) Brand New Day', 'Paw Patrol - The Dino Movie', '2001: A Space Odyssey',
    'Calle Málaga (Malaga Street)', 'Final Cut', 'The Final Cut', 'The French Dispatch', 'Speed Racer',
    'One Sings, the Other Doesn\'t', 'Royal Opera: Carmen', 'Toy Story 5', 'The Anniversary',
    'AK47 Story', 'The Preview', 'WALL-E'
  ].map(t => [t, t]),

  // Odds and ends
  ['Truth or Consequence (Amyl &amp; The Sniffers)', 'Truth or Consequence (Amyl & The Sniffers)'],
  ['Laputa: Castle in the Sky (1986)', 'Laputa: Castle in the Sky', [], '1986']
];

for (const [raw, title, tags = [], year = null] of CASES) {
  test(`parse: ${raw}`, () => {
    const got = parseTitle(raw, rules, now);
    assert.deepEqual(
      { title: got.title, tags: [...got.tags].sort(), year: got.year },
      { title, tags: [...tags].sort(), year }
    );
  });
}

// [scraped title, the two films or null]
for (const [raw, films] of [
  ['Casablanca + Maltese Falcon, The', ['Casablanca', 'Maltese Falcon, The']],
  ['Boy and the Heron, The + Wind Rises, The', ['Boy and the Heron, The', 'Wind Rises, The']],
  ['Blade Runner: Final Cut + Dune (1984)', ['Blade Runner: Final Cut', 'Dune (1984)']],
  ['Yojimbo+ Sanjuro', ['Yojimbo', 'Sanjuro']],
  ['Lucifer Rising + Inauguration of the Pleasure Dome', ['Lucifer Rising', 'Inauguration of the Pleasure Dome']],
  ['Shrek and Shrek 2', ['Shrek', 'Shrek 2']],
  ['Home Alone and Home Alone 2: Lost in New York', ['Home Alone', 'Home Alone 2: Lost in New York']],
  ['DUNE: PART ONE &amp; TWO - DOUBLE FEATURE', ['DUNE: PART ONE', 'DUNE: PART TWO']],
  ['BLADE RUNNER (1982) & BLADE RUNNER 2049 - DOUBLE FEATURE', ['BLADE RUNNER (1982)', 'BLADE RUNNER 2049']],
  // Looks like two, so the scraper checks whether the whole thing is a film
  ['Romeo + Juliet', ['Romeo', 'Juliet']],
  // One film, or a film with something extra
  ...['Minions & Monsters', 'You, Me & Tuscany', 'Moss & Freud', 'Orwell: 2+2=5', 'Asako I & II', 'Thelma & Louise (4K Restoration)',
    'Emma & Thomas', 'Harry Potter and the Deathly Hallows: Part 2', 'Double Indemnity (1944)', 'Alien Double Feature',
    'Pink Flamingos + Drag Bingo', 'Tastes of Africa + Q&A', 'The Adventures of Priscilla, Queen of the Desert + Shadow Cast'
  ].map(t => [t, null])
]) {
  test(`double feature: ${raw}`, () => assert.deepEqual(splitDoubleFeature(raw), films));
}

test('unknown festival codes are flagged, known ones are not', () => {
  assert.equal(parseTitle('XYZ27 Some Film', rules, now).unknownPrefix, 'XYZ27');
  assert.equal(parseTitle('GER26 Karla', rules, now).unknownPrefix, null);
});

test('searches include translated and unaccented forms', () => {
  const queries = generateQueryVariants('Calle Málaga (Malaga Street)').map(v => v.q);
  assert.ok(queries.includes('Calle Málaga'));
  assert.ok(queries.includes('Calle Malaga'));
  assert.deepEqual(generateQueryVariants('Spider-Man: Brand New Day').map(v => v.q), ['Spider-Man: Brand New Day']);
});

test('isSameTitle ignores case, punctuation and accents only', () => {
  assert.ok(isSameTitle('Focker In-Law', 'Focker-in-Law'));
  assert.ok(isSameTitle('Romería', 'ROMERIA'));
  assert.ok(isSameTitle('Tom & Jerry', 'Tom and Jerry'));
  assert.ok(!isSameTitle('Toy Story 5', 'Toy Story 4'));
});

test('TMDB spelling is used only for the same title, and never to shout', () => {
  assert.equal(displayTitle('Focker-in-Law', 'Focker In-Law'), 'Focker In-Law');
  assert.equal(displayTitle("Disney's Hexed", 'Hexed'), 'Hexed');
  assert.equal(displayTitle("Jodorowsky's Dune", 'Jodorowsky’s Dune'), "Jodorowsky's Dune");
  assert.equal(displayTitle('La Bola Negra', 'LA BOLA NEGRA'), 'La Bola Negra');
  assert.equal(displayTitle('Toy Story 5', 'Toy Story 4'), 'Toy Story 5');
  assert.equal(displayTitle('The Fox', undefined), 'The Fox');
});

test('scoring', () => {
  const s = (c, t, y) => scoreCandidate(c, t, y, now);
  assert.equal(s({ title: 'Top Gun: Maverick' }, 'Top Gun: Maverick').score, 1);
  assert.equal(s({ title: 'Hexed' }, "Disney's Hexed").score, 1);
  assert.equal(s({ name: 'Twin Peaks', first_air_date: '1990-04-08' }, 'Twin Peaks').score, 1);
  assert.ok(s({ title: 'Drive' }, 'Top Gun: Maverick').score < 0.5);
  assert.ok(s({ title: 'Toy Story 4' }, 'Toy Story 5').score < 0.65, 'wrong sequel must not be trusted');
  assert.ok(
    s({ title: 'Crash', release_date: '1996-07-17' }, 'Crash', '1996').rank >
    s({ title: 'Crash', release_date: '2005-05-06', popularity: 90 }, 'Crash', '1996').rank, 'year decides');
  assert.ok(
    s({ title: 'The Fox', release_date: '2026-11-01' }, 'The Fox').rank >
    s({ title: 'The Fox', release_date: '1967-12-13', popularity: 5 }, 'The Fox').rank, 'current release wins');
});

import { initializeApp } from 'firebase/app';
import {
  getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword,
} from 'firebase/auth';

import {
  getDatabase, ref, set, get,
} from 'firebase/database';

/* ==========================================================================
   Firebase setup
   ========================================================================== */

const firebaseConfig = {
  apiKey: 'AIzaSyD_UQT0nGeyyH6FeLdp9DhdjlfJfOK2m28',
  authDomain: 'robust-tracker-399622.firebaseapp.com',
  projectId: 'robust-tracker-399622',
  storageBucket: 'robust-tracker-399622.appspot.com',
  messagingSenderId: '568356302154',
  appId: '1:568356302154:web:f89365fccd0df7a2c3a5b3',
  databaseURL: 'https://robust-tracker-399622-default-rtdb.firebaseio.com',
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getDatabase(app);

// Set once a user signs in or registers; cleared on sign-out.
let uid;

/* ==========================================================================
   DOM references
   ========================================================================== */

const submitTypeInput = document.getElementById('submit-type');
const signInForm = document.getElementById('sign-in-form');
const signOutLink = document.getElementById('signOutLink');

const gameModeForm = document.getElementById('game-mode-form');
const gameModeTypeInput = document.getElementById('mode-type');
const normalDiffButton = document.getElementById('normal-diff');
const hardDiffButton = document.getElementById('hard-diff');
const expertDiffButton = document.getElementById('expert-diff');

const gameContainer = document.getElementById('game-container');
const originalMap = document.getElementById('map');
const mapDiv = document.getElementById('map');
const panoramaDiv = document.getElementById('pano');
const expandMapButton = document.getElementById('expand-map-button');
const guessButton = document.getElementById('guess-button');
const scoreOverlay = document.getElementById('score-overlay');
const roundScoreP = document.getElementById('round-score');
const distanceP = document.getElementById('distance');
const playAgainButton = document.getElementById('play-again');

const timer = document.getElementById('timer');
const timeRemaining = document.getElementById('time-remaining');

const leaderboardLink = document.getElementById('leaderboardLink');
const leaderboardSection = document.getElementById('leaderboardSection');
const aboutSection = document.getElementById('aboutSection');
const aboutLink = document.getElementById('aboutLink');
const projectTitleLink = document.getElementById('projectTitle');

/* ==========================================================================
   Google Maps state
   ========================================================================== */

let sv; // StreetViewService
let map; // Guessing map
let panorama; // Street View panorama
let guessMarker;
let locationMarker;
let line; // Guess-to-actual polyline drawn after each round

// Actual location coordinates for the current round (set once Street View resolves)
let newLat;
let newLng;

// The player's guess coordinates for the current round
let guessLat;
let guessLng;

let intervalId; // Round countdown interval
let mapExpanded = false;

const MAX_ROUNDS = 5;
const ROUND_INTERMISSION_MS = 5000;

// The guessing map's untouched layout, captured on load so it can be restored
// after being temporarily repositioned into the score overlay.
const initialPosition = {
  position: originalMap.style.position,
  top: originalMap.style.top,
  left: originalMap.style.left,
  transform: originalMap.style.transform,
  bottom: originalMap.style.bottom,
  right: originalMap.style.right,
};

/* ==========================================================================
   Scoring
   ========================================================================== */

/**
 * Exponential decay so a close guess is rewarded far more than a linear
 * curve would, while distant guesses still land above zero.
 */
function calculateScore(distance) {
  const maxScore = 5000;
  const scale = 2000; // lower = harsher distance penalty, higher = more forgiving
  const score = maxScore * Math.exp(-distance / scale);
  return Math.max(0, Math.round(score));
}

function toRadians(angle) {
  return angle * (Math.PI / 180);
}

/** Great-circle distance between two coordinates, in kilometers. */
function haversineDistance(lat1, lon1, lat2, lon2) {
  const R = 6371;
  const dLat = toRadians(lat2 - lat1);
  const dLon = toRadians(lon2 - lon1);
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(toRadians(lat1))
    * Math.cos(toRadians(lat2)) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/** Persists a completed game's score to the leaderboard. */
async function updateUserScore(score) {
  const topScoreRef = ref(db, `leaderboard/${uid}/topScore`);
  const accumulatedScoreRef = ref(db, `leaderboard/${uid}/accumulatedScore`);

  let topScore;
  let accumulatedScore;

  await get(topScoreRef).then((snapshot) => {
    topScore = snapshot.val();
  });
  await get(accumulatedScoreRef).then((snapshot) => {
    accumulatedScore = snapshot.val();
  });

  if (score > topScore) {
    set(topScoreRef, score);
  }
  set(accumulatedScoreRef, accumulatedScore + score);
}

/* ==========================================================================
   Timer
   ========================================================================== */

function startTimer(roundDuration, onEnd) {
  let time = roundDuration;

  intervalId = setInterval(() => {
    let minutes = parseInt(time / 60, 10);
    let seconds = parseInt(time % 60, 10);

    minutes = minutes < 10 ? `0${minutes}` : minutes;
    seconds = seconds < 10 ? `0${seconds}` : seconds;
    timeRemaining.innerHTML = `${minutes}:${seconds}`;

    if (time <= 0) {
      clearInterval(intervalId);
      onEnd();
    }
    time -= 1;
  }, 1000);
}

function stopTimer() {
  if (intervalId !== undefined) {
    clearInterval(intervalId);
    intervalId = undefined;
  }
}

/* ==========================================================================
   Guessing map
   ========================================================================== */

/** Places (or replaces) the player's guess marker and reveals the guess button. */
function placeGuessMarker(latLng) {
  if (guessButton.style.display !== 'block') {
    guessButton.style.display = 'block';
  }
  if (guessMarker !== undefined) {
    guessMarker.setMap(null);
    guessMarker = undefined;
  }
  // eslint-disable-next-line no-undef
  guessMarker = new google.maps.Marker({
    position: latLng,
    map,
    icon: 'icons/map-marker.png',
  });
  guessLat = latLng.lat();
  guessLng = latLng.lng();
}

function resetMap() {
  map.setCenter({ lat: 0, lng: 0 });
  map.setZoom(1);
}

/** Collapses the guessing map back to its normal size and resets the toggle label. */
function resetMapSize() {
  mapExpanded = false;
  mapDiv.classList.remove('expanded');
  expandMapButton.textContent = '⤢ Expand Map';
}

/** Toggles the guessing map between its normal size and an expanded size. */
function toggleMapSize() {
  mapExpanded = !mapExpanded;
  mapDiv.classList.toggle('expanded', mapExpanded);
  expandMapButton.textContent = mapExpanded ? '⤡ Shrink Map' : '⤢ Expand Map';
  // Give the CSS transition time to finish, then let Google Maps recalculate its tiles
  setTimeout(() => {
    // eslint-disable-next-line no-undef
    google.maps.event.trigger(map, 'resize');
  }, 300);
}
expandMapButton.addEventListener('click', toggleMapSize);

/** Restores the guessing map to its original slot in the game container. */
function returnMapToGameContainer() {
  gameContainer.appendChild(originalMap);
  originalMap.style.position = initialPosition.position;
  originalMap.style.top = initialPosition.top;
  originalMap.style.left = initialPosition.left;
  originalMap.style.transform = initialPosition.transform;
  originalMap.style.bottom = initialPosition.bottom;
  originalMap.style.right = initialPosition.right;
}

/** Draws the dashed guess-to-actual line once a round has been scored. */
function createLine(lat1, lon1, lat2, lon2) {
  const lineSymbol = {
    path: 'M 0, -1 0,1',
    strokeOpacity: 1,
    scale: 4,
  };
  // eslint-disable-next-line no-undef
  line = new google.maps.Polyline({
    path: [{ lat: lat1, lng: lon1 }, { lat: lat2, lng: lon2 }],
    strokeColor: 'purple',
    strokeOpacity: 0,
    icons: [{ icon: lineSymbol, offset: '0', repeat: '20px' }],
    map,
  });
  line.setMap(map);
}

/**
 * Moves the guessing map into the score overlay, drops a marker on the
 * actual location, and pans to it. Used at the end of every round,
 * regardless of whether the player guessed in time.
 *
 * Takes the resolved panorama coordinates (not the original randomly
 * sampled point) so the marker lines up with the line drawn by
 * createLine(), which is also based on the resolved coordinates —
 * Street View can snap to a panorama a short distance from the
 * original sample point.
 */
function revealActualLocation(actualLat, actualLng, topPercent) {
  scoreOverlay.appendChild(originalMap);
  originalMap.style.position = 'absolute';
  originalMap.style.top = topPercent;
  originalMap.style.left = '50%';
  originalMap.style.transform = 'translate(-50%, -50%)';

  // eslint-disable-next-line no-undef
  locationMarker = new google.maps.Marker({ position: { lat: actualLat, lng: actualLng }, map });
  map.panTo(locationMarker.position);
}

/* ==========================================================================
   Random location generation
   ========================================================================== */

/** Reverse-geocodes a point; a populated address is a reasonable proxy for "on land". */
async function isLandLocation(lat, lng) {
  const apiKey = 'AIzaSyD_UQT0nGeyyH6FeLdp9DhdjlfJfOK2m28';
  const response = await fetch(
    `https://maps.googleapis.com/maps/api/geocode/json?latlng=${lat},${lng}&key=${apiKey}`,
  );
  const data = await response.json();
  return data.results.length > 0 && (data.results[0].address_components.length > 1);
}

// Rough land-heavy bounding boxes, used to bias random sampling away from open ocean
const CONTINENT_BOUNDS = [
  {
    name: 'North America', minLat: 25, maxLat: 60, minLng: -125, maxLng: -70,
  },
  {
    name: 'South America', minLat: -55, maxLat: 10, minLng: -80, maxLng: -35,
  },
  {
    name: 'Europe', minLat: 36, maxLat: 70, minLng: -10, maxLng: 40,
  },
  {
    name: 'Africa', minLat: -35, maxLat: 37, minLng: -15, maxLng: 50,
  },
  {
    name: 'Asia', minLat: 5, maxLat: 70, minLng: 40, maxLng: 150,
  },
  {
    name: 'Australia', minLat: -40, maxLat: -10, minLng: 113, maxLng: 153,
  },
];

// Guaranteed-land fallback points, used only if repeated sampling fails
const FALLBACK_LOCATIONS = [
  { lat: 48.8566, lng: 2.3522 }, // Paris
  { lat: 35.6762, lng: 139.6503 }, // Tokyo
  { lat: -33.8688, lng: 151.2093 }, // Sydney
  { lat: 40.7128, lng: -74.006 }, // New York
  { lat: -22.9068, lng: -43.1729 }, // Rio de Janeiro
  { lat: 1.3521, lng: 103.8198 }, // Singapore
  { lat: 51.5072, lng: -0.1276 }, // London
  { lat: -1.2921, lng: 36.8219 }, // Nairobi
];

/**
 * Samples within land-heavy continent boxes (instead of the whole globe) and
 * caps retries so this can never hang indefinitely over open ocean.
 */
async function getRandomLocation() {
  const MAX_ATTEMPTS = 15;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    const bounds = CONTINENT_BOUNDS[Math.floor(Math.random() * CONTINENT_BOUNDS.length)];
    const randomLat = Math.random() * (bounds.maxLat - bounds.minLat) + bounds.minLat;
    const randomLng = Math.random() * (bounds.maxLng - bounds.minLng) + bounds.minLng;

    // eslint-disable-next-line no-await-in-loop
    if (await isLandLocation(randomLat, randomLng)) {
      // eslint-disable-next-line no-undef
      return new google.maps.LatLng(randomLat, randomLng);
    }
  }

  // eslint-disable-next-line no-console
  console.warn(`No land found after ${MAX_ATTEMPTS} attempts, using a fallback location`);
  const fallback = FALLBACK_LOCATIONS[Math.floor(Math.random() * FALLBACK_LOCATIONS.length)];
  // eslint-disable-next-line no-undef
  return new google.maps.LatLng(fallback.lat, fallback.lng);
}

/** Resolves a Street View panorama near a location, widening the search radius as needed. */
async function processSVData(loc, rad) {
  return new Promise((resolve, reject) => {
    sv.getPanorama({ location: loc, radius: rad }, async (data, status) => {
      // eslint-disable-next-line no-undef
      if (status === google.maps.StreetViewStatus.ZERO_RESULTS) {
        resolve(await processSVData(loc, rad * 10));
      // eslint-disable-next-line no-undef
      } else if (status === google.maps.StreetViewStatus.OK) {
        const newLatLng = data.location.latLng;
        newLat = newLatLng.lat();
        newLng = newLatLng.lng();
        panorama.setPano(data.location.pano);
        panorama.setPov({ heading: 270, pitch: 0 });
        panorama.setVisible(true);
        resolve({ newLat, newLng });
      } else {
        // eslint-disable-next-line no-console
        console.error('Error getting panoramic street view');
        reject(new Error('Error getting panoramic street view'));
      }
    });
  });
}

/* ==========================================================================
   Google Maps bootstrap
   ========================================================================== */

async function initialize() {
  // eslint-disable-next-line no-undef
  sv = new google.maps.StreetViewService();
  // eslint-disable-next-line no-undef
  panorama = new google.maps.StreetViewPanorama(document.getElementById('pano'));
  panorama.setOptions({ showRoadLabels: false, addressControl: false });

  // eslint-disable-next-line no-undef
  map = new google.maps.Map(document.getElementById('map'), {
    center: { lat: 0, lng: 0 },
    zoom: 1,
    streetViewControl: false,
    disableDefaultUI: true,
    clickableIcons: false,
    gestureHandling: 'greedy',
  });
}
window.initialize = initialize;

/* ==========================================================================
   Solo game loop
   ========================================================================== */

/**
 * Cleans up markers/lines from the round just played, restores the map to
 * the game container, and either starts the next round or ends the game.
 */
function scheduleNextRound(round, scoreAccumulated, roundDuration) {
  setTimeout(() => {
    scoreOverlay.style.display = 'none';
    timer.style.display = 'block';

    if (line !== undefined) {
      line.setMap(null);
      line = undefined;
    }
    if (locationMarker !== undefined) {
      locationMarker.setMap(null);
      locationMarker = undefined;
    }
    if (guessMarker !== undefined) {
      guessMarker.setMap(null);
      guessMarker = undefined;
    }

    returnMapToGameContainer();

    if (round < MAX_ROUNDS) {
      // eslint-disable-next-line no-use-before-define
      playSoloGame(roundDuration, round + 1, scoreAccumulated);
    } else {
      // eslint-disable-next-line no-use-before-define
      endSoloGame(scoreAccumulated);
    }
  }, ROUND_INTERMISSION_MS);
}

/** Displays the final score, hides gameplay UI, and wires up "Play Again". */
function endSoloGame(scoreAccumulated) {
  updateUserScore(scoreAccumulated);
  signOutLink.classList.remove('disabled');

  timer.style.display = 'none';
  guessButton.style.display = 'none';
  scoreOverlay.style.display = 'block';
  mapDiv.style.display = 'none';
  expandMapButton.style.display = 'none';
  distanceP.innerHTML = '';
  playAgainButton.style.display = 'block';
  roundScoreP.innerHTML = `Game over.<br>Your score for this game is <span>${scoreAccumulated}</span>`;

  function handlePlayAgain() {
    scoreOverlay.style.display = 'none';
    playAgainButton.style.display = 'none';
    // eslint-disable-next-line no-use-before-define
    getGamemode();
    playAgainButton.removeEventListener('click', handlePlayAgain);
    playAgainButton.removeEventListener('touchstart', handlePlayAgain);
  }
  playAgainButton.addEventListener('click', handlePlayAgain);
  playAgainButton.addEventListener('touchstart', handlePlayAgain);
}

/** Plays a single round, then recurses (or ends the game) via scheduleNextRound. */
async function playSoloGame(roundDuration, round, scoreAccumulated) {
  signOutLink.classList.add('disabled');

  resetMap();
  returnMapToGameContainer();
  mapDiv.style.display = 'block';
  panoramaDiv.style.display = 'flex';
  scoreOverlay.style.display = 'none';
  resetMapSize();
  expandMapButton.style.display = 'block';

  const location = await getRandomLocation();
  const locationData = await processSVData(location, 100);
  const latitude = locationData.newLat;
  const longitude = locationData.newLng;

  timer.style.display = 'block';
  stopTimer();

  const mapClickListener = map.addListener('click', (e) => {
    placeGuessMarker(e.latLng);
  });
  const mapTouchListener = map.addListener('touchstart', (e) => {
    e.preventDefault();
    placeGuessMarker(e.latLng);
  });

  /** Common teardown once a round has been decided, either by guess or timeout. */
  function endRound() {
    stopTimer();
    // eslint-disable-next-line no-undef
    google.maps.event.removeListener(mapClickListener);
    // eslint-disable-next-line no-undef
    google.maps.event.removeListener(mapTouchListener);
    // eslint-disable-next-line no-use-before-define
    guessButton.removeEventListener('click', handleGuessClick);
    timer.style.display = 'none';
    guessButton.style.display = 'none';
    scoreOverlay.style.display = 'block';
    resetMapSize();
    expandMapButton.style.display = 'none';
  }

  /** Player clicked "Drop Pin" before time ran out. */
  function handleGuessClick() {
    endRound();

    const distance = haversineDistance(newLat, newLng, guessLat, guessLng);
    createLine(latitude, longitude, guessLat, guessLng);
    guessLat = undefined;
    guessLng = undefined;

    const roundScore = calculateScore(distance);
    const newScoreAccumulated = scoreAccumulated + roundScore;
    roundScoreP.innerHTML = `Score for this round is <span>${roundScore}</span><br>Your overall score is <span>${newScoreAccumulated}</span>`;
    distanceP.innerHTML = `Guess was <span>${Math.round(distance)}</span> km away from the location`;

    revealActualLocation(latitude, longitude, '60%');
    scheduleNextRound(round, newScoreAccumulated, roundDuration);
  }
  guessButton.addEventListener('click', handleGuessClick);

  startTimer(roundDuration, () => {
    endRound();

    let newScoreAccumulated = scoreAccumulated;

    if (guessLat !== undefined && guessLng !== undefined) {
      // A guess marker was placed, but "Drop Pin" was never clicked — score it anyway.
      const distance = haversineDistance(newLat, newLng, guessLat, guessLng);
      createLine(latitude, longitude, guessLat, guessLng);
      guessLat = undefined;
      guessLng = undefined;

      const roundScore = calculateScore(distance);
      newScoreAccumulated += roundScore;
      roundScoreP.innerHTML = `Score for this round is <span>${roundScore}</span><br>Your overall score is <span>${newScoreAccumulated}</span>`;
      distanceP.innerHTML = `Guess was <span>${Math.round(distance)}</span> km away from the location`;
      revealActualLocation(latitude, longitude, '50%');
    } else {
      roundScoreP.innerHTML = `Guessing time ran out!<br>Your overall score is <span>${newScoreAccumulated}</span>`;
      distanceP.innerHTML = '';
      revealActualLocation(latitude, longitude, '60%');
    }

    scheduleNextRound(round, newScoreAccumulated, roundDuration);
  });
}

/* ==========================================================================
   Game mode selection
   ========================================================================== */

function handleNormalDiff() {
  gameModeTypeInput.value = 'normal-solo';
}
function handleHardDiff() {
  gameModeTypeInput.value = 'hard-solo';
}
function handleExpertDiff() {
  gameModeTypeInput.value = 'expert-solo';
}

const ROUND_DURATIONS = {
  'normal-solo': 120, // 2 minutes
  'hard-solo': 60, // 1 minute
  'expert-solo': 30, // 30 seconds
};

function handleSubmit(event) {
  function removeEventListeners() {
    normalDiffButton.removeEventListener('click', handleNormalDiff);
    hardDiffButton.removeEventListener('click', handleHardDiff);
    expertDiffButton.removeEventListener('click', handleExpertDiff);
    gameModeForm.removeEventListener('submit', handleSubmit);
  }
  event.preventDefault();

  const gameMode = gameModeTypeInput.value;
  gameModeForm.style.display = 'none';

  const roundDuration = ROUND_DURATIONS[gameMode];
  if (roundDuration !== undefined) {
    playSoloGame(roundDuration, 1, 0);
  }

  removeEventListeners();
}

/** Shows the difficulty-selection form and wires up its buttons. */
function getGamemode() {
  signInForm.style.display = 'none';
  gameModeForm.style.display = 'block';

  mapDiv.style.display = 'none';
  panoramaDiv.style.display = 'none';
  playAgainButton.style.display = 'none';
  expandMapButton.style.display = 'none';

  normalDiffButton.addEventListener('click', handleNormalDiff);
  hardDiffButton.addEventListener('click', handleHardDiff);
  expertDiffButton.addEventListener('click', handleExpertDiff);
  gameModeForm.addEventListener('submit', handleSubmit);
}

/* ==========================================================================
   Authentication
   ========================================================================== */

document.getElementById('sign-in-button').addEventListener('click', () => {
  submitTypeInput.value = 'sign-in';
});
document.getElementById('register-button').addEventListener('click', () => {
  submitTypeInput.value = 'register';
});

signInForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const emailInput = document.getElementById('email');
  const passwordInput = document.getElementById('password');

  if (submitTypeInput.value === 'sign-in') {
    signInWithEmailAndPassword(auth, emailInput.value, passwordInput.value)
      .then((userCredential) => {
        uid = userCredential.user.uid;
        auth.uid = uid;
        signOutLink.style.display = 'block';
        getGamemode();
      })
      .catch((error) => {
        // eslint-disable-next-line no-console
        console.error(error.message);
      });
  } else if (submitTypeInput.value === 'register') {
    createUserWithEmailAndPassword(auth, emailInput.value, passwordInput.value)
      .then((userCredential) => {
        const { user } = userCredential;
        uid = user.uid;
        auth.uid = uid;
        signOutLink.style.display = 'block';

        set(ref(db, `leaderboard/${user.uid}/email/`), emailInput.value);
        set(ref(db, `leaderboard/${user.uid}/topScore/`), 0);
        set(ref(db, `leaderboard/${user.uid}/accumulatedScore/`), 0);

        getGamemode();
      })
      .catch((error) => {
        // eslint-disable-next-line no-console
        console.error(error.message);
      });
  }
});

function handleSignOut() {
  auth.signOut();
  uid = undefined;

  normalDiffButton.removeEventListener('click', handleNormalDiff);
  hardDiffButton.removeEventListener('click', handleHardDiff);
  expertDiffButton.removeEventListener('click', handleExpertDiff);
  gameModeForm.removeEventListener('submit', handleSubmit);

  gameModeForm.style.display = 'none';
  mapDiv.style.display = 'none';
  panoramaDiv.style.display = 'none';
  expandMapButton.style.display = 'none';
  signOutLink.style.display = 'none';
  signInForm.style.display = 'block';
}
signOutLink.addEventListener('click', handleSignOut);

/* ==========================================================================
   Leaderboard
   ========================================================================== */

async function populateLeaderboard() {
  const topScoresTable = document.querySelector('#topScoresLeaderboard tbody');
  const accumulatedScoresTable = document.querySelector('#accumulatedScoresLeaderboard tbody');

  if (!uid) {
    topScoresTable.innerHTML = '';
    accumulatedScoresTable.innerHTML = '';
    return;
  }

  try {
    const snapshot = await get(ref(db, 'leaderboard'));
    const leaderboardData = [];
    snapshot.forEach((childSnapshot) => {
      const userId = childSnapshot.key;
      const { email, topScore, accumulatedScore } = childSnapshot.val();
      leaderboardData.push({
        userId, email, topScore, accumulatedScore,
      });
    });

    const topScoreSortedData = [...leaderboardData].sort((a, b) => b.topScore - a.topScore);
    const accumulatedScoreSortedData = [...leaderboardData].sort(
      (a, b) => b.accumulatedScore - a.accumulatedScore,
    );

    topScoresTable.innerHTML = '';
    accumulatedScoresTable.innerHTML = '';

    topScoreSortedData.forEach(({ email, topScore }, index) => {
      const row = `<tr><td>${index + 1}</td><td>${email}</td><td>${topScore}</td></tr>`;
      topScoresTable.insertAdjacentHTML('beforeend', row);
    });

    accumulatedScoreSortedData.forEach(({ email, accumulatedScore }, index) => {
      const row = `<tr><td>${index + 1}</td><td>${email}</td><td>${accumulatedScore}</td></tr>`;
      accumulatedScoresTable.insertAdjacentHTML('beforeend', row);
    });
  } catch (error) {
    // eslint-disable-next-line no-console
    console.error('Error fetching leaderboard data:', error);
  }
}

/* ==========================================================================
   Top-level navigation (leaderboard / about panels)
   ========================================================================== */

projectTitleLink.addEventListener('click', () => {
  leaderboardSection.style.display = 'none';
  aboutSection.style.display = 'none';
});

leaderboardLink.addEventListener('click', () => {
  if (leaderboardSection.style.display === 'block') {
    leaderboardSection.style.display = 'none';
    return;
  }
  aboutSection.style.display = 'none';
  leaderboardSection.style.display = 'block';
  populateLeaderboard();
});

aboutLink.addEventListener('click', () => {
  if (aboutSection.style.display === 'block') {
    aboutSection.style.display = 'none';
    return;
  }
  leaderboardSection.style.display = 'none';
  aboutSection.style.display = 'block';
});

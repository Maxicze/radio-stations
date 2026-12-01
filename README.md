# Maxicze's Radio Stations (Foundry VTT v12 / v13)

Adds a **Radio** tab to the sidebar (📻, next to the Music tab). The GM creates radio stations; every player
tunes in to whichever station they want, independently of the others. Stations broadcast **nonstop**.

## For the GM

1. Open the **Radio** tab (or click **Radio** in the header of the Music / Playlists tab).
2. Click **New station** and set:
   - **name** and **frequency** (MHz, e.g. `98.5`, must be unique),
   - one or more **playlists** from the Music tab,
   - **order**: *in order* (as sorted in the playlist) or *shuffle* (a new mix every loop, never the same
     track twice in a row at the loop boundary),
   - accent colour, an optional **logo** (picked with Foundry's file browser; shown as the background of the station's
     card in the list, and small on the radio display and in the on-screen overlay), and whether the station is
     **hidden from players**.
3. Per-station buttons: show/hide for players, rebuild track list, edit, delete.
   When editing you can tick **Restart broadcast from the beginning**.

### Radio configuration window

The **Radio configuration** button at the bottom of the Radio tab opens a separate window:

- **Look & overlay** — the style used by everyone (*Neon (cyber)*, *Car display*, *Terminal*, *Classic (amber)*) and
  the **on-screen radio overlay**: a small radio display for everyone tuned in, with frequency, station, track,
  progress and a scrolling **info bar**. It has three sizes (− / +): a minimised bar, the compact display, and the
  full radio with the station dots on the dial, arrows and volume. Each player can drag or hide it (and bring it back
  with the screen button in the Radio tab). Changing station plays a short "tuning" glitch.
- **Players see the station list** — when off, players have no list in the Radio tab and must find stations with the
  arrows or the dots on the dial, like turning a real radio knob. Players never see track counts or total length.
- **Players** — **Switch all players** to a station: you (the GM) and every connected player, also those with the radio
  off (e.g. they walk into a room where a radio is playing). Whoever had it off hears it at the set volume (default
  20 %); those already listening keep their volume (but at least that much). **Turn radio off for everyone** (GM
  included) ends the scene. Also available per station
  (tower icon) in the Radio tab. Shows who listens to what.
- **Add messages** — your own news from the world, **one per line**, so you can add several at once. Pick the station
  (or all) and the duration in minutes (0 = no limit), then **On air now** or **Add to queue**.
- **On air** — messages repeating in the info bars with a live countdown; edit, restart, move back to the queue or
  delete. Expired ones stay greyed out until you clear them.
- **Queue** — prepared messages waiting their turn. With **Play one after another automatically** the next one goes on
  air when the previous queued message expires (needs a GM online); otherwise they wait until you press ▶. Reorder
  with the arrows.

### Pausing the radio for everyone

Use **Pause radio** in the Playlists (Music) tab or at the bottom of the Radio tab when you want to play your own
music in a scene. The radio goes silent for all players and every station freezes. While paused, the Radio tab icon
**blinks for the GM** as a reminder. **Resume radio** brings it back for everyone, exactly where it stopped.

Adding, removing, renaming or re-sorting sounds in a playlist updates the stations that use it automatically
(the active GM's client reads the new tracks' lengths).

## For players

- Click a station (in the list or a marker on the dial) to tune in; ⏮ / ⏭ jump between stations, ⏻ turns the radio off.
- The display shows the frequency, station, current track, progress and the next track.
- Avatars under each station show who is listening to it.
- Volume: the radio's own slider, multiplied by Foundry's global **Music** volume slider.
- The chosen station is remembered and resumes after reloading (the browser may need one click first).

## How it works

Playback is purely local in each browser (the shared Foundry playlist playback is not touched).
Each station has a start time; from the synchronised server clock and the track lengths every client computes
what is on air right now, so everyone on the same station hears the same moment of the same track, and
the station "plays" even when nobody is listening. Track lengths are read once by the GM and stored with the station.

## Macro API

```js
const radio = game.modules.get("radio-stations").api;
radio.stations();          // list of stations
radio.tuneFrequency(98.5); // tune in by frequency
radio.tune(stationId);     // tune in by id
radio.off();               // turn the radio off
radio.nowPlaying();        // what is playing on the current station
radio.refresh();           // GM: rebuild all track lists
radio.open();              // open the Radio tab
radio.pause();             // GM: pause the radio for everyone
radio.resume();            // GM: resume it where it stopped
radio.togglePause();       // GM: toggle
radio.addMessage("Curfew in the Old Town", 15);   // GM: info-bar message for 15 minutes (all stations)
radio.addMessages(["News 1", "News 2"], { minutes: 5 });   // several at once
radio.queueMessages(["Later 1", "Later 2"], { minutes: 3 }); // into the queue
radio.startNextInQueue();  // GM: put the next queued message on air
radio.switchAllPlayers(stationId);  // GM: tune every player in (radio-off players at the set volume)
radio.switchAllPlayersOff();        // GM: turn the radio off for everyone
radio.openConfig();        // GM: open the configuration window
radio.messages();          // list of info-bar messages
radio.setSkin("car");      // GM: "neon" | "car" | "terminal" | "classic"
radio.openStationEditor(); // GM: open the "New station" form
const settings = await radio.promptStation({ name: "Night FM", playlistNames: ["Night FM"] }); // GM: station form without the playlist list (null = cancelled)
await radio.createStation(settings, [playlist.id]); // GM: create a station from those settings and playlists
```

With **Maxicze's Music Importer & Playlist Manager** installed, every import (from disk, a server folder,
YouTube or SoundCloud) has a **Create a radio station** option: the import goes into a new playlist and a
station is created from it right away.

---

# Maxicze's Radio Stations — PL

Dodaje zakładkę **Radio** w pasku bocznym. MG tworzy stacje (nazwa, częstotliwość, playlisty z zakładki Muzyka,
kolejność: po kolei lub losowo), a każdy gracz dostraja się do wybranej przez siebie stacji. Stacje nadają bez
przerwy, w kółko — wszyscy słuchający tej samej stacji słyszą to samo w tym samym momencie. Głośność radia jest
mnożona przez globalny suwak muzyki Foundry.

**Konfiguracja radia** (przycisk na dole zakładki Radio, tylko MG) otwiera osobne okno: wygląd radia (Neon,
Wyświetlacz samochodowy, Terminal, Klasyczny) i nakładka na ekranie graczy; **przełączenie wszystkich (MG i graczy)** na
stację — także tych z wyłączonym radiem, którzy usłyszą je cicho (domyślnie 20%), jak radio grające w pomieszczeniu;
**komunikaty** ze świata (kilka naraz, jeden na linię) z czasem trwania w minutach oraz **kolejka** gotowych
komunikatów, które wchodzą na antenę po sobie automatycznie albo czekają, aż MG je włączy.

**Wstrzymaj radio** (zakładka Playlisty lub dół zakładki Radio) wycisza radio wszystkim graczom i zamraża stacje —
MG może puścić własną muzykę do sceny. Dopóki radio jest wstrzymane, ikona zakładki Radio **miga u MG**.
**Wznów radio** przywraca je wszystkim dokładnie od miejsca wstrzymania.

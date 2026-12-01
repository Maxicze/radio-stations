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
   - accent colour, and whether the station is **hidden from players**.
3. Per-station buttons: show/hide for players, rebuild track list, edit, delete.
   When editing you can tick **Restart broadcast from the beginning**.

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
```

---

# Maxicze's Radio Stations — PL

Dodaje zakładkę **Radio** w pasku bocznym. MG tworzy stacje (nazwa, częstotliwość, playlisty z zakładki Muzyka,
kolejność: po kolei lub losowo), a każdy gracz dostraja się do wybranej przez siebie stacji. Stacje nadają bez
przerwy, w kółko — wszyscy słuchający tej samej stacji słyszą to samo w tym samym momencie. Głośność radia jest
mnożona przez globalny suwak muzyki Foundry.

**Wstrzymaj radio** (zakładka Playlisty lub dół zakładki Radio) wycisza radio wszystkim graczom i zamraża stacje —
MG może puścić własną muzykę do sceny. Dopóki radio jest wstrzymane, ikona zakładki Radio **miga u MG**.
**Wznów radio** przywraca je wszystkim dokładnie od miejsca wstrzymania.

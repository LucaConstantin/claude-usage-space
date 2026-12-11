// macOS "now playing" — asks Spotify / Apple Music via AppleScript.
// Only queries an app that is already running (never launches it).
const { execFile } = require('child_process');

const SCRIPT = `
on q(appName)
  if application appName is running then
    using terms from application "Music"
      tell application appName
        if player state is stopped then return ""
        set st to "Paused"
        if player state is playing then set st to "Playing"
        set t to current track
        return st & tab & (name of t) & tab & (artist of t) & tab & (album of t)
      end tell
    end using terms from
  end if
  return ""
end q
set r to ""
try
  set r to q("Spotify")
end try
if r is "" or r starts with "Paused" then
  try
    set m to q("Music")
    if m is not "" and (r is "" or m starts with "Playing") then set r to m
  end try
end if
return r
`;

function getMediaInfoMac() {
  return new Promise((resolve) => {
    execFile('osascript', ['-e', SCRIPT], { timeout: 4000 }, (err, stdout) => {
      if (err) return resolve({ status: 'None' });
      const line = String(stdout || '').replace(/\n$/, '');
      if (!line) return resolve({ status: 'None' });
      const [status, title, artist, album] = line.split('\t');
      resolve({ status, title: title || '', artist: artist || '', album: album || '', thumb: '', thumbType: '' });
    });
  });
}

module.exports = { getMediaInfoMac };

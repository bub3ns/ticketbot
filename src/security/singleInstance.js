'use strict';

const fs = require('node:fs');
const path = require('node:path');

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM oznacza, że proces istnieje, ale należy do innego użytkownika
    return err && err.code === 'EPERM';
  }
}

/**
 * Zapewnia działanie maksymalnie jednej instancji bota naraz (chroni przed podwójnymi odpowiedziami na Discordzie).
 */
function acquireSingleInstanceLock(lockPath) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      fs.writeFileSync(fd, `${process.pid}\n`, 'utf8');
      fs.closeSync(fd);

      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        try {
          const content = fs.readFileSync(lockPath, 'utf8').trim();
          if (Number.parseInt(content, 10) === process.pid) {
            fs.unlinkSync(lockPath);
          }
        } catch {
          // Plik mógł już zostać usunięty
        }
      };

      return { ok: true, release };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;

      let existingPid = null;
      try {
        existingPid = Number.parseInt(fs.readFileSync(lockPath, 'utf8').trim(), 10);
      } catch {
        existingPid = null;
      }

      if (existingPid && existingPid !== process.pid && isPidAlive(existingPid)) {
        return { ok: false, existingPid };
      }

      // Stary, martwy lock po nagłym ubiciu procesu — bezpiecznie usuń i spróbuj ponownie
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // ignore
      }
    }
  }

  return { ok: false, existingPid: null };
}

module.exports = { acquireSingleInstanceLock };

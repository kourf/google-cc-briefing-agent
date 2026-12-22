/** Lance tous les fichiers *.test.js en parallèle ; échoue si un seul échoue. Lancer : npm test */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const files = fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.js')).sort();
let failed = 0;
let left = files.length;
files.forEach((f) =>
  execFile(process.execPath, [path.join(__dirname, f)], { timeout: 60000 }, (error, out, err) => {
    process.stdout.write(out);
    if (error) {
      failed++;
      console.error(`ÉCHEC : ${f}\n${err || error.message}`);
    }
    if (--left === 0) {
      console.log(`${files.length - failed}/${files.length} fichiers de test réussis.`);
      process.exitCode = failed ? 1 : 0;
    }
  })
);

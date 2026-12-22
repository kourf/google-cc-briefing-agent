/**
 * Apps Script charge les fichiers de src/ un par un, dans l'ordre alphabétique.
 * Un fichier ne doit donc jamais utiliser, au chargement, un service défini dans un fichier suivant.
 * Ce test rejoue ce chargement, dans l'ordre et dans l'ordre inverse. À lancer avant chaque « clasp push » : npm test
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const dir = path.join(__dirname, '..', 'src');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js')).sort();
let failed = 0;
[files, [...files].reverse()].forEach((order, i) => {
  const context = vm.createContext({ console });
  order.forEach((f) => {
    try {
      vm.runInContext(fs.readFileSync(path.join(dir, f), 'utf8'), context, { filename: f });
    } catch (error) {
      failed++;
      console.error(`ÉCHEC (${i ? 'ordre inverse' : 'ordre normal'}) ${f} : ${error.message}`);
    }
  });
});
console.log(failed ? `${failed} erreur(s) de chargement : NE PAS mettre en ligne.` : `OK : ${files.length} fichiers se chargent dans tous les sens.`);
process.exitCode = failed ? 1 : 0;

// Enable only after the owner publishes a specific starter-library release.
// A source-code ZIP is not a material library and is never offered as one.
const release = Object.freeze({published: false, downloadURL: null});
const repository = 'https://github.com/NewtonLi233/perfumer-agent';
function status() {
  const available = release.published && typeof release.downloadURL === 'string' &&
    release.downloadURL.startsWith(repository + '/releases/download/');
  return {available, downloadURL: available ? release.downloadURL : null,
    message: available ? 'Download the starter material library from the project release.' : 'Not yet available. Download will open here after the repository and starter package are public.'};
}
function downloadURL() {
  const current = status();
  if (!current.available) throw Error('The starter material package is not public yet.');
  return current.downloadURL;
}
module.exports = {status, downloadURL};

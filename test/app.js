/**
 * Daily Vehicle Log - PWA hors ligne (UNOPS Bangui)
 * Les saisies sont gardées dans IndexedDB puis envoyées au script Apps Script.
 */

// Version de test : script relié à la copie du classeur UNOPS RCA, jamais aux données réelles.
const URL_SCRIPT = 'https://script.google.com/macros/s/AKfycbxvdIpcGglUVLIzr8rEBtUbetHcQC_lumkmL-wXLco3ahk0T1lGbUEwEKdMecWTrLWD/exec';

const INTERVALLE_SYNCHRO_MS = 60 * 1000;
// Sur un réseau 2G/3G instable, une requête peut rester bloquée sans jamais échouer.
const DELAI_MAX_REQUETE_MS = 45 * 1000;
const TAILLE_MAX_PHOTO_PX = 1280;
const NB_SAISIES_HISTORIQUE = 10;
const VEHICULE_AUTRE = 'Autre (à préciser en commentaire)';

const STATUT = { EN_ATTENTE: 'en_attente', ENVOYEE: 'envoyee', REFUSEE: 'refusee' };

// ---------- IndexedDB ----------

// Le test et l'application en service partagent le même site : base et clés séparées pour ne jamais mêler leurs saisies.
const NOM_BASE = 'vehicle_log-test';
let base = null;

// Safari sur iPhone peut laisser la première ouverture d'IndexedDB sans réponse après le lancement :
// on attend que le moteur réponde à indexedDB.databases() avant d'ouvrir la base.
async function attendreIndexedDB() {
  if (!window.indexedDB) throw new Error('IndexedDB absent');
  if (!indexedDB.databases) return;
  for (let essai = 0; essai < 30; essai++) {
    const pret = await Promise.race([
      indexedDB.databases().then(() => true, () => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 100))
    ]);
    if (pret) return;
  }
}

async function ouvrirBase() {
  await attendreIndexedDB();
  return new Promise((resolve, reject) => {
    // Sans réponse au bout de 5 secondes, on prévient l'utilisateur au lieu de laisser l'écran figé.
    const delai = setTimeout(() => reject(new Error('IndexedDB sans réponse')), 5000);
    const requete = indexedDB.open(NOM_BASE, 1);
    requete.onupgradeneeded = () => {
      const bd = requete.result;
      bd.createObjectStore('saisies', { keyPath: 'id' });
      // Permet de se reconnecter hors ligne avec un code déjà validé sur ce téléphone.
      bd.createObjectStore('conducteurs', { keyPath: 'code' });
    };
    requete.onsuccess = () => { clearTimeout(delai); base = requete.result; resolve(); };
    requete.onerror = () => { clearTimeout(delai); reject(requete.error); };
  });
}

// crypto.randomUUID n'existe pas avant iOS 15.4 : on construit le même format à partir de getRandomValues.
function nouvelIdentifiant() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const octets = crypto.getRandomValues(new Uint8Array(16));
  octets[6] = (octets[6] & 0x0f) | 0x40;
  octets[8] = (octets[8] & 0x3f) | 0x80;
  const hexa = Array.from(octets, (o) => o.toString(16).padStart(2, '0')).join('');
  return hexa.slice(0, 8) + '-' + hexa.slice(8, 12) + '-' + hexa.slice(12, 16) + '-' + hexa.slice(16, 20) + '-' + hexa.slice(20);
}

function operation(magasin, mode, action) {
  return new Promise((resolve, reject) => {
    const transaction = base.transaction(magasin, mode);
    const requete = action(transaction.objectStore(magasin));
    transaction.oncomplete = () => resolve(requete ? requete.result : undefined);
    transaction.onerror = () => reject(transaction.error);
  });
}

const enregistrerSaisie = (saisie) => operation('saisies', 'readwrite', (m) => m.put(saisie));
const supprimerSaisie = (id) => operation('saisies', 'readwrite', (m) => m.delete(id));
const lireSaisies = () => operation('saisies', 'readonly', (m) => m.getAll());
const enregistrerConducteur = (c) => operation('conducteurs', 'readwrite', (m) => m.put(c));
const lireConducteur = (code) => operation('conducteurs', 'readonly', (m) => m.get(code));
const oublierConducteur = (code) => operation('conducteurs', 'readwrite', (m) => m.delete(code));

// ---------- Session ----------

// La session est petite (code, nom, véhicules) : localStorage suffit.
function lireSession() {
  try {
    return JSON.parse(localStorage.getItem('test_session_conducteur'));
  } catch (_) {
    return null;
  }
}

function ecrireSession(session) {
  if (session) localStorage.setItem('test_session_conducteur', JSON.stringify(session));
  else localStorage.removeItem('test_session_conducteur');
}

let session = null;
let photoCompressee = '';
let synchroEnCours = false;

// ---------- Éléments de l'écran ----------

const $ = (id) => document.getElementById(id);
const etatReseau = $('networkStatus');
const compteurAttente = $('pendingCount');
const derniereSynchro = $('lastSync');
const boutonSynchro = $('btnSyncNow');
const zoneMessage = $('alertBox');
const ecranCode = $('loginScreen');
const ecranSaisie = $('formScreen');
const ecranCarburant = $('ecranCarburant');
const ecranHistorique = $('historyScreen');
const listeHistorique = $('historyList');
const formulaireCode = $('loginForm');
const champCode = $('driverCodeInput');
const nomConducteur = $('displayDriverName');
const boutonChangerConducteur = $('btnLogout');
const listeVehicules = $('vehiculeSelect');
const champConducteur = $('conducteurNom');
const formulaireSaisie = $('logForm');
const champKilometrage = $('kilometrageInput');
const champDestination = $('destinationInput');
const champCommentaire = $('commentaireInput');
const champPhoto = $('photoInput');
const apercuPhoto = $('photoPreview');
const libellePhoto = $('photoLibelle');
const libelleCommentaire = $('commentaireLabel');
const aideCommentaire = $('commentaireAide');
const boutonEnregistrer = $('btnSubmit');
const modaleErreurs = $('modaleErreurs');
const listeModale = $('modaleListe');

// ---------- Mise à jour de l'application ----------

// Les fichiers sont servis depuis le téléphone : une nouvelle version s'installe en arrière-plan
// mais l'écran ouvert reste l'ancien. On le signale au lieu de recharger d'office, ce qui effacerait une saisie en cours.
function surveillerMiseAJour() {
  // Sans version déjà en place, c'est la première installation : rien de nouveau à annoncer.
  const versionPrecedente = navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (versionPrecedente) $('carteMiseAJour').classList.remove('hidden');
  });
  navigator.serviceWorker.register('./sw.js').then((inscription) => {
    // Une application laissée ouverte toute la journée ne recharge jamais sa page : on vérifie au retour à l'écran.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') inscription.update().catch(() => {});
    });
  }).catch(console.error);
}

$('btnRecharger').addEventListener('click', () => window.location.reload());

// ---------- Démarrage ----------

window.addEventListener('DOMContentLoaded', async () => {
  if ('serviceWorker' in navigator) surveillerMiseAJour();
  // Sans cette demande, Android peut vider IndexedDB quand le téléphone manque d'espace.
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persist();
  }

  try {
    await ouvrirBase();
  } catch (err) {
    // Les navigateurs intégrés (WhatsApp, Mail, Outlook) refusent parfois ce stockage sur iPhone.
    afficherMessage("Stockage du téléphone indisponible. Ouvrez le lien dans Safari ou Chrome (pas depuis WhatsApp), puis rouvrez l'application.", 'error', 0);
    return;
  }

  session = lireSession();
  if (session) afficherEcranSaisie();

  afficherEtatReseau();
  afficherDerniereSynchro();
  await rafraichirAffichage();

  window.addEventListener('online', () => { afficherEtatReseau(); synchroniser(true); });
  window.addEventListener('offline', afficherEtatReseau);
  setInterval(() => { if (navigator.onLine) synchroniser(true); }, INTERVALLE_SYNCHRO_MS);

  // Des saisies peuvent attendre depuis la dernière ouverture.
  if (navigator.onLine) synchroniser(true);
});

// ---------- Affichage ----------

function afficherEtatReseau() {
  const enLigne = navigator.onLine;
  etatReseau.className = 'reseau ' + (enLigne ? 'en-ligne' : 'hors-ligne');
  etatReseau.querySelector('use').setAttribute('href', enLigne ? '#i-wifi' : '#i-wifi-off');
  etatReseau.querySelector('span').textContent = enLigne ? 'En ligne' : 'Hors ligne';
}

function changerTexteBouton(bouton, texte) {
  bouton.querySelector('span').textContent = texte;
}

function afficherDerniereSynchro() {
  const date = localStorage.getItem('test_derniere_synchro');
  derniereSynchro.textContent = date
    ? 'Dernier envoi : ' + new Date(date).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' })
    : 'Aucun envoi pour le moment';
}

function afficherMessage(texte, type = 'error', dureeMs = 5000) {
  zoneMessage.textContent = texte;
  zoneMessage.className = 'notification ' + type;
  clearTimeout(afficherMessage.minuterie);
  if (dureeMs) afficherMessage.minuterie = setTimeout(() => zoneMessage.classList.add('hidden'), dureeMs);
}

async function rafraichirAffichage() {
  const saisies = await lireSaisies();
  const enAttente = saisies.filter((s) => s.statut === STATUT.EN_ATTENTE).length;
  const refusees = saisies.filter((s) => s.statut === STATUT.REFUSEE).length;
  compteurAttente.textContent = enAttente + ' saisie(s) en attente' + (refusees ? ' · ' + refusees + ' refusée(s)' : '');

  const recentes = saisies
    .sort((a, b) => b.dateSaisie.localeCompare(a.dateSaisie))
    .slice(0, NB_SAISIES_HISTORIQUE);

  listeHistorique.innerHTML = '';
  for (const saisie of recentes) {
    const ligne = document.createElement('li');
    ligne.className = saisie.statut;
    const icone = { en_attente: '#i-sync', envoyee: '#i-save', refusee: '#i-alert' }[saisie.statut];
    ligne.innerHTML = '<svg class="ic"><use href="' + icone + '"/></svg><div></div>';
    const texte = ligne.querySelector('div');
    const quand = new Date(saisie.dateSaisie).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
    const libelleStatut = { en_attente: 'En attente', envoyee: 'Envoyée', refusee: 'Refusée' }[saisie.statut];
    texte.textContent = saisie.module === 'carburant'
      ? resumeCarburant(saisie) + ' · ' + libelleStatut
      : (saisie.typeTrajet || '') + ' · ' + saisie.kilometrage + ' km · ' + libelleStatut;
    const detail = document.createElement('small');
    const objet = saisie.module === 'carburant' && saisie.operation === 'approvisionnement' ? saisie.fournisseur : saisie.vehicule;
    detail.textContent = quand + ' · ' + objet + (saisie.erreur ? ' · ' + saisie.erreur : '');
    texte.appendChild(detail);
    listeHistorique.appendChild(ligne);
  }
  ecranHistorique.classList.toggle('hidden', recentes.length === 0 || !session || !['saisie', 'carburant'].includes(vueActive));
}

function remplirListe(liste, valeurs, valeurParDefaut) {
  const choixActuel = liste.value;
  liste.innerHTML = '<option value="">Sélectionner</option>';
  for (const valeur of valeurs) {
    const option = document.createElement('option');
    option.value = valeur;
    option.textContent = valeur;
    liste.appendChild(option);
  }
  liste.value = valeurs.includes(choixActuel) ? choixActuel : (valeurParDefaut || '');
}

function afficherEcranSaisie() {
  nomConducteur.textContent = session.nom;
  // Le nom vient du code : personne ne peut saisir au nom d'un autre conducteur.
  champConducteur.value = session.nom;
  remplirListe(listeVehicules, session.vehicules, '');
  afficherAideCommentaire();
  ecranCode.classList.add('hidden');
  mettreAJourNavigation();
  preparerFormulaire();
}

// ---------- Préremplissage du trajet ----------

// Au-delà, un « Début » sans « Fin » est un oubli : on ne propose plus de le terminer.
const DUREE_MAX_TRAJET_H = 48;
let trajetOuvert = null;
// La synchronisation réaffiche cet écran toutes les minutes : sans ce drapeau, elle écraserait une saisie en cours.
let formulaireTouche = false;
formulaireSaisie.addEventListener('input', () => { formulaireTouche = true; });
formulaireSaisie.addEventListener('change', () => { formulaireTouche = true; });

// Le dernier mouvement de la personne sur ce téléphone. Il est gardé hors ligne, donc le préremplissage
// marche sans réseau ; un trajet commencé sur un autre téléphone donne le formulaire normal.
async function chercherTrajetOuvert() {
  const miennes = (await lireSaisies())
    .filter((s) => s.module !== 'carburant' && s.conducteur === session.nom)
    .sort((a, b) => b.dateSaisie.localeCompare(a.dateSaisie));
  const derniere = miennes[0];
  if (!derniere || derniere.typeTrajet !== 'Début du trajet') return { ouvert: null, dernierVehicule: derniere ? derniere.vehicule : '' };
  const heures = (Date.now() - new Date(derniere.dateSaisie).getTime()) / 3600000;
  return { ouvert: heures <= DUREE_MAX_TRAJET_H ? derniere : null, dernierVehicule: derniere.vehicule };
}

function cocher(nom, valeur) {
  const choix = document.querySelector('input[name="' + nom + '"][value="' + valeur + '"]');
  if (choix) choix.checked = true;
}

// Ce qui ne change pas entre le départ et l'arrivée est repris ; le kilométrage et le carburant,
// qui se mesurent, restent toujours à remplir : une valeur reprise par défaut finirait par être fausse.
async function preparerFormulaire() {
  if (!session || formulaireTouche) return;
  const { ouvert, dernierVehicule } = await chercherTrajetOuvert();
  trajetOuvert = ouvert && session.vehicules.includes(ouvert.vehicule) ? ouvert : null;
  $('bandeauTrajet').classList.toggle('hidden', !trajetOuvert);
  if (trajetOuvert) {
    cocher('typeTrajet', 'Fin du trajet');
    listeVehicules.value = trajetOuvert.vehicule;
    champDestination.value = trajetOuvert.destination;
    champKilometrage.placeholder = 'Départ : ' + trajetOuvert.kilometrage.toLocaleString('fr-FR') + ' km';
    const heure = new Date(trajetOuvert.dateSaisie).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
    $('resumeTrajet').textContent = trajetOuvert.vehicule + ' · parti à ' + heure + ' vers ' + trajetOuvert.destination +
      '. Indiquez le kilométrage et le carburant à l\'arrivée.';
    return;
  }
  cocher('typeTrajet', 'Début du trajet');
  // Un conducteur reprend le plus souvent le même véhicule : on le propose, il reste modifiable.
  if (!listeVehicules.value && session.vehicules.includes(dernierVehicule)) listeVehicules.value = dernierVehicule;
  champKilometrage.placeholder = 'Ex. 154200';
}

$('btnAutreTrajet').addEventListener('click', () => {
  trajetOuvert = null;
  formulaireTouche = true;
  formulaireSaisie.reset();
  champConducteur.value = session.nom;
  champKilometrage.placeholder = 'Ex. 154200';
  $('bandeauTrajet').classList.add('hidden');
  cocher('typeTrajet', 'Début du trajet');
});

// ---------- Réseau ----------

async function appelerScript(options, parametres = '') {
  const abandon = new AbortController();
  const minuterie = setTimeout(() => abandon.abort(), DELAI_MAX_REQUETE_MS);
  try {
    const reponse = await fetch(URL_SCRIPT + parametres, { ...options, signal: abandon.signal });
    return await reponse.json();
  } finally {
    clearTimeout(minuterie);
  }
}

// Les listes du carburant sont gardées avec la session : l'écran Carburant marche hors ligne comme la saisie des trajets.
function sessionDepuis(code, reponse) {
  return {
    code: code, nom: reponse.conducteur, role: reponse.role, conducteurs: reponse.conducteurs,
    vehicules: reponse.vehicules, carburant: reponse.carburant || null
  };
}

function demanderReferentiel(code) {
  return appelerScript({ method: 'GET' }, '?action=referentiel&code=' + encodeURIComponent(code));
}

// ---------- Code conducteur ----------

// Le code enregistré ne marche plus (nouveau code ou compte désactivé) : retour à l'écran du code.
// Les saisies déjà en file gardent leur code : le script les accepte après le passage à 8 chiffres,
// mais les refuse après un changement de tous les codes, quand l'ancien code a pu être deviné.
async function revoquerSession(reponse) {
  const ancienCode = session.code;
  ecrireSession(null);
  session = null;
  await oublierConducteur(ancienCode);
  mettreAJourNavigation();
  ecranCode.classList.remove('hidden');
  afficherMessage(
    (reponse.codeChange ? 'Votre code a changé.' : "Votre code n'est plus valide.") +
    ' Entrez le nouveau code donné par votre administrateur.' +
    (reponse.saisiesRefusees ? '' : ' Vos saisies en attente seront quand même envoyées.'),
    'error', 0);
}

// ---------- Codes faux sur ce téléphone ----------

// Après 3 codes faux, le téléphone impose une attente qui double à chaque nouvel échec (30 s, 1 min, 2 min... 15 min au plus).
// Le script a sa propre limite ; celle-ci ralentit surtout les essais au hasard dans l'application.
const ESSAIS_LIBRES = 3;
const ATTENTE_MAX_S = 15 * 60;

function lireEchecsCode() {
  try {
    return JSON.parse(localStorage.getItem('test_echecs_code')) || { nombre: 0, jusqua: 0 };
  } catch (_) {
    return { nombre: 0, jusqua: 0 };
  }
}

function noterCodeFaux() {
  const echecs = lireEchecsCode();
  echecs.nombre++;
  if (echecs.nombre >= ESSAIS_LIBRES) {
    const attente = Math.min(30 * Math.pow(2, echecs.nombre - ESSAIS_LIBRES), ATTENTE_MAX_S);
    echecs.jusqua = Date.now() + attente * 1000;
  }
  localStorage.setItem('test_echecs_code', JSON.stringify(echecs));
  bloquerSaisieCode();
}

function bloquerSaisieCode() {
  const bouton = formulaireCode.querySelector('button');
  const restant = Math.ceil((lireEchecsCode().jusqua - Date.now()) / 1000);
  if (restant <= 0) {
    bouton.disabled = false;
    bouton.textContent = 'Valider mon code';
    return;
  }
  bouton.disabled = true;
  bouton.textContent = 'Trop de codes faux : attendez ' + (restant >= 60 ? Math.floor(restant / 60) + ' min ' + String(restant % 60).padStart(2, '0') : restant + ' s');
  clearTimeout(bloquerSaisieCode.minuterie);
  bloquerSaisieCode.minuterie = setTimeout(bloquerSaisieCode, 1000);
}

bloquerSaisieCode();

formulaireCode.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (lireEchecsCode().jusqua > Date.now()) return;
  const code = champCode.value.trim();
  if (!/^\d{6,8}$/.test(code)) {
    afficherMessage('Le code doit comporter 8 chiffres (6 pour les anciens codes).');
    return;
  }

  if (navigator.onLine) {
    afficherMessage('Vérification du code...', 'success', 0);
    try {
      const reponse = await demanderReferentiel(code);
      if (!reponse.ok) {
        if (!reponse.temporaire && !reponse.codeChange) noterCodeFaux();
        afficherMessage(reponse.erreur || 'Code non reconnu.', 'error', 0);
        return;
      }
      localStorage.removeItem('test_echecs_code');
      session = sessionDepuis(code, reponse);
      await enregistrerConducteur(session);
      ouvrirSession();
      return;
    } catch (_) {
      // Réseau annoncé mais inutilisable : on tente le code déjà connu sur ce téléphone.
    }
  }

  const connu = await lireConducteur(code);
  if (connu) {
    session = connu;
    ouvrirSession();
  } else {
    afficherMessage("Pas de réseau et ce code n'a jamais été utilisé sur ce téléphone. Une première connexion avec réseau est nécessaire.", 'error', 0);
  }
});

function ouvrirSession() {
  ecrireSession(session);
  zoneMessage.classList.add('hidden');
  champCode.value = '';
  // Nouvelle personne connectée : le formulaire repart vierge et se préremplit pour elle.
  formulaireSaisie.reset();
  formulaireTouche = false;
  afficherEcranSaisie();
}

// Chaque saisie garde son propre code : changer de conducteur ne bloque pas les envois en attente.
boutonChangerConducteur.addEventListener('click', () => {
  ecrireSession(null);
  session = null;
  mettreAJourNavigation();
  ecranCode.classList.remove('hidden');
});

// ---------- Véhicule « Autre » ----------

// Pour un véhicule hors liste, le commentaire est le seul endroit où l'identifier.
function afficherAideCommentaire() {
  const autre = listeVehicules.value === VEHICULE_AUTRE;
  libelleCommentaire.classList.toggle('requis', autre);
  aideCommentaire.classList.toggle('hidden', !autre);
}

listeVehicules.addEventListener('change', afficherAideCommentaire);

// ---------- Photo ----------

champPhoto.addEventListener('change', async () => {
  const fichier = champPhoto.files[0];
  photoCompressee = '';
  apercuPhoto.style.display = 'none';
  libellePhoto.textContent = 'Prendre une photo (compteur, véhicule)';
  if (!fichier) return;

  // Empêche d'enregistrer avant la fin de la compression, sinon la photo serait perdue.
  boutonEnregistrer.disabled = true;
  changerTexteBouton(boutonEnregistrer, 'Préparation de la photo...');
  try {
    photoCompressee = await compresserPhoto(fichier);
    apercuPhoto.src = photoCompressee;
    apercuPhoto.style.display = 'block';
    libellePhoto.textContent = 'Photo prête. Toucher pour la reprendre';
  } catch (_) {
    champPhoto.value = '';
    afficherMessage('Impossible de lire cette photo. Reprenez-la.');
  } finally {
    boutonEnregistrer.disabled = false;
    changerTexteBouton(boutonEnregistrer, 'Enregistrer la saisie');
  }
});

async function compresserPhoto(fichier) {
  const adresse = URL.createObjectURL(fichier);
  try {
    const image = await new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = adresse;
    });
    const echelle = Math.min(1, TAILLE_MAX_PHOTO_PX / Math.max(image.width, image.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(image.width * echelle);
    canvas.height = Math.round(image.height * echelle);
    canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.7);
  } finally {
    URL.revokeObjectURL(adresse);
  }
}

// ---------- Enregistrement d'une saisie ----------

formulaireSaisie.addEventListener('submit', async (e) => {
  e.preventDefault();
  const vehicule = listeVehicules.value;
  const kilometrage = Number(champKilometrage.value);
  const destination = champDestination.value.trim();
  const carburant = document.querySelector('input[name="carburant"]:checked');
  const typeTrajet = document.querySelector('input[name="typeTrajet"]:checked');
  const commentaire = champCommentaire.value.trim();

  const champsManquants = [];
  if (!typeTrajet) champsManquants.push(['carteTrajet', "Type d'enregistrement du trajet", 'Choisissez « Début du trajet » ou « Fin du trajet ».']);
  if (!vehicule) champsManquants.push(['carteVehicule', 'Véhicule utilisé', 'Sélectionnez le véhicule.']);
  if (!champKilometrage.value) champsManquants.push(['carteKilometrage', 'Kilométrage actuel', 'Indiquez le kilométrage affiché au compteur.']);
  else if (!Number.isInteger(kilometrage) || kilometrage <= 0) champsManquants.push(['carteKilometrage', 'Kilométrage actuel', 'Le kilométrage doit être un nombre entier, sans virgule ni espace.']);
  if (!destination) champsManquants.push(['carteDestination', 'Destination du déplacement', 'Indiquez la destination.']);
  if (!carburant) champsManquants.push(['carteCarburant', 'Niveau de carburant', 'Choisissez le niveau de carburant.']);
  // À la fin d'un trajet connu, le compteur ne peut pas avoir reculé depuis le départ.
  const finDuTrajetOuvert = trajetOuvert && typeTrajet && typeTrajet.value === 'Fin du trajet' && vehicule === trajetOuvert.vehicule;
  if (finDuTrajetOuvert && Number.isInteger(kilometrage) && kilometrage > 0 && kilometrage < trajetOuvert.kilometrage) {
    champsManquants.push(['carteKilometrage', 'Kilométrage actuel', 'Le compteur ne peut pas être inférieur au départ (' +
      trajetOuvert.kilometrage.toLocaleString('fr-FR') + ' km).']);
  }
  if (vehicule === VEHICULE_AUTRE && !commentaire) champsManquants.push(['carteCommentaire', 'Commentaire', 'Véhicule « Autre » : indiquez ici l\'immatriculation et le modèle.']);

  effacerErreurs();
  if (champsManquants.length) {
    signalerChampsManquants(champsManquants);
    return;
  }

  const saisies = await lireSaisies();
  const dernierReleve = Math.max(0, ...saisies.filter((s) => s.module !== 'carburant' && s.vehicule === vehicule).map((s) => s.kilometrage));
  if (kilometrage < dernierReleve &&
      !confirm('Le dernier relevé de ' + vehicule + ' sur ce téléphone est ' + dernierReleve + ' km. Confirmer ' + kilometrage + ' km ?')) {
    return;
  }

  try {
    await enregistrerSaisie({
      id: nouvelIdentifiant(),
      code: session.code,
      dateSaisie: new Date().toISOString(),
      typeTrajet: typeTrajet.value,
      conducteur: session.nom,
      vehicule: vehicule,
      kilometrage: kilometrage,
      destination: destination,
      carburant: carburant.value,
      commentaire: commentaire,
      photoBase64: photoCompressee,
      statut: STATUT.EN_ATTENTE
    });
  } catch (_) {
    afficherMessage("La saisie n'a pas pu être enregistrée : mémoire du téléphone pleine ?", 'error', 0);
    return;
  }

  formulaireSaisie.reset();
  listeVehicules.value = vehicule;
  champConducteur.value = session.nom;
  photoCompressee = '';
  apercuPhoto.style.display = 'none';
  libellePhoto.textContent = 'Prendre une photo (compteur, véhicule)';
  afficherAideCommentaire();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  afficherMessage('Saisie enregistrée sur le téléphone.', 'success');
  await rafraichirAffichage();
  formulaireTouche = false;
  await preparerFormulaire();
  if (navigator.onLine) synchroniser(true);
});

// ---------- Champs obligatoires ----------

function effacerErreur(carte) {
  carte.classList.remove('en-erreur');
  const message = carte.querySelector('.erreur-champ');
  if (message) message.remove();
}

function effacerErreurs() {
  formulaireSaisie.querySelectorAll('.en-erreur').forEach(effacerErreur);
}

function allerAuChamp(idCarte) {
  const carte = $(idCarte);
  carte.scrollIntoView({ behavior: 'smooth', block: 'center' });
  const champ = carte.querySelector('select, input:not([type="radio"]), textarea');
  if (champ) setTimeout(() => champ.focus({ preventScroll: true }), 400);
}

function fermerModale() {
  modaleErreurs.classList.add('hidden');
}

function signalerChampsManquants(champsManquants) {
  listeModale.innerHTML = '';
  for (const [idCarte, nom, consigne] of champsManquants) {
    const carte = $(idCarte);
    carte.classList.add('en-erreur');
    const message = document.createElement('small');
    message.className = 'erreur-champ';
    message.innerHTML = '<svg class="ic"><use href="#i-alert"/></svg><span></span>';
    message.querySelector('span').textContent = consigne;
    carte.appendChild(message);

    const element = document.createElement('li');
    element.innerHTML = '<button type="button"><svg class="ic"><use href="#i-alert"/></svg><span></span></button>';
    element.querySelector('span').textContent = nom;
    element.querySelector('button').addEventListener('click', () => { fermerModale(); allerAuChamp(idCarte); });
    listeModale.appendChild(element);
  }
  modaleErreurs.classList.remove('hidden');
  $('modaleFermer').onclick = () => { fermerModale(); allerAuChamp(champsManquants[0][0]); };
}

// Le message disparaît dès que le conducteur corrige le champ concerné.
formulaireSaisie.addEventListener('input', (e) => {
  const carte = e.target.closest('.carte.en-erreur');
  if (carte) effacerErreur(carte);
});
formulaireSaisie.addEventListener('change', (e) => {
  const carte = e.target.closest('.carte.en-erreur');
  if (carte) effacerErreur(carte);
  if (e.target === listeVehicules && listeVehicules.value !== VEHICULE_AUTRE) effacerErreur($('carteCommentaire'));
});
modaleErreurs.addEventListener('click', (e) => { if (e.target === modaleErreurs) fermerModale(); });

// ---------- Synchronisation ----------

boutonSynchro.addEventListener('click', () => synchroniser(false));

async function synchroniser(automatique) {
  if (synchroEnCours) return;
  if (!navigator.onLine) {
    if (!automatique) afficherMessage('Pas de connexion Internet. Les saisies restent sur le téléphone.');
    return;
  }

  synchroEnCours = true;
  boutonSynchro.disabled = true;
  changerTexteBouton(boutonSynchro, 'Envoi...');
  let envoyees = 0;
  let coupure = false;

  try {
    const fileAttente = (await lireSaisies())
      .filter((s) => s.statut === STATUT.EN_ATTENTE)
      .sort((a, b) => a.dateSaisie.localeCompare(b.dateSaisie));

    for (const saisie of fileAttente) {
      let reponse;
      try {
        const { statut, erreur, ...contenu } = saisie;
        reponse = await appelerScript({
          method: 'POST',
          // text/plain évite la requête préalable CORS, qu'Apps Script ne sait pas traiter.
          headers: { 'Content-Type': 'text/plain;charset=utf-8' },
          body: JSON.stringify(contenu)
        });
      } catch (_) {
        coupure = true;
        break;
      }

      if (reponse.ok) {
        // La photo est sur Drive : on libère la place sur le téléphone, la ligne reste pour l'historique.
        await enregistrerSaisie({ ...saisie, statut: STATUT.ENVOYEE, photoBase64: '', erreur: '' });
        envoyees++;
      } else if (reponse.temporaire) {
        coupure = true;
        break;
      } else {
        await enregistrerSaisie({ ...saisie, statut: STATUT.REFUSEE, photoBase64: '', erreur: reponse.erreur });
      }
    }

    if (!coupure) {
      localStorage.setItem('test_derniere_synchro', new Date().toISOString());
      await mettreAJourReferentiel();
    }
    await purgerHistorique();
  } finally {
    synchroEnCours = false;
    boutonSynchro.disabled = false;
    changerTexteBouton(boutonSynchro, 'Synchroniser');
    afficherDerniereSynchro();
    await rafraichirAffichage();
  }

  if (envoyees) afficherMessage(envoyees + ' saisie(s) envoyée(s).', 'success');
  else if (coupure && !automatique) afficherMessage('Envoi interrompu, nouvel essai automatique dans une minute.');
}

// Un véhicule ajouté dans la feuille apparaît ainsi sans que le conducteur ait à se reconnecter.
async function mettreAJourReferentiel() {
  if (!session) return;
  try {
    const reponse = await demanderReferentiel(session.code);
    if (!reponse.ok) {
      if (!reponse.temporaire) await revoquerSession(reponse);
      return;
    }
    session = sessionDepuis(session.code, reponse);
    ecrireSession(session);
    await enregistrerConducteur(session);
    afficherEcranSaisie();
    if (vueActive === 'carburant') afficherEcranCarburant();
  } catch (_) {
    // Le référentiel en cache reste valable jusqu'au prochain essai.
  }
}

async function purgerHistorique() {
  const envoyees = (await lireSaisies())
    .filter((s) => s.statut === STATUT.ENVOYEE)
    .sort((a, b) => b.dateSaisie.localeCompare(a.dateSaisie));
  for (const ancienne of envoyees.slice(NB_SAISIES_HISTORIQUE)) {
    await supprimerSaisie(ancienne.id);
  }
}

// ---------- Installation sur l'écran d'accueil ----------

// Chrome, Edge et Samsung Internet signalent par cet événement que l'application peut être installée.
// On le garde pour lancer l'installation depuis notre bouton, même quand le navigateur n'affiche rien.
let demandeInstallation = null;

function ouverteCommeApplication() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

function afficherInvitationInstallation(visible) {
  const masqueeParUtilisateur = sessionStorage.getItem('test_installation_masquee') === 'oui';
  $('carteInstallation').classList.toggle('hidden', !visible || masqueeParUtilisateur);
}

function etapesInstallation() {
  const agent = navigator.userAgent;
  const appareilApple = /iphone|ipad|ipod/i.test(agent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const icone = (id) => '<svg class="ic"><use href="#' + id + '"/></svg>';
  if (appareilApple) {
    return [
      'Ouvrez cette page dans Safari (l\'installation n\'est pas possible depuis WhatsApp ou une autre application).',
      'Touchez ' + icone('i-share') + ' Partager, en bas de l\'écran.',
      'Choisissez « Sur l\'écran d\'accueil », puis touchez « Ajouter ».'
    ];
  }
  if (/android/i.test(agent)) {
    return [
      'Ouvrez cette page dans Chrome (l\'installation n\'est pas possible depuis WhatsApp ou une autre application).',
      'Touchez ' + icone('i-dots') + ' le menu, en haut à droite.',
      'Choisissez « Installer l\'application » ou « Ajouter à l\'écran d\'accueil ».'
    ];
  }
  if (/safari/i.test(agent) && !/chrome|chromium|edg/i.test(agent)) {
    return ['Dans la barre de menus de Safari, ouvrez « Fichier ».', 'Choisissez « Ajouter au Dock ».'];
  }
  return [
    'Ouvrez cette page dans Google Chrome ou Microsoft Edge.',
    'Cliquez sur l\'icône d\'installation à droite de la barre d\'adresse, ou ouvrez le menu et choisissez « Installer Daily Vehicle Log ».'
  ];
}

async function installerApplication() {
  if (demandeInstallation) {
    demandeInstallation.prompt();
    const choix = await demandeInstallation.userChoice;
    // Le navigateur n'accepte qu'une seule demande par événement.
    demandeInstallation = null;
    if (choix.outcome === 'accepted') afficherInvitationInstallation(false);
    return;
  }
  $('etapesInstallation').innerHTML = etapesInstallation().map((etape) => '<li>' + etape + '</li>').join('');
  $('modaleInstallation').classList.remove('hidden');
}

async function preparerInstallation() {
  if (ouverteCommeApplication()) {
    localStorage.setItem('test_app_installee', 'oui');
    return;
  }
  if (localStorage.getItem('test_app_installee') === 'oui') return;
  if (navigator.getInstalledRelatedApps) {
    try {
      if ((await navigator.getInstalledRelatedApps()).length) {
        localStorage.setItem('test_app_installee', 'oui');
        return;
      }
    } catch (_) {
      // Navigateur qui ne permet pas cette vérification : on se fie aux autres indices.
    }
  }
  // Sur Chrome et Edge, seul l'événement beforeinstallprompt prouve que l'application n'est pas installée : on l'attend.
  if ('onbeforeinstallprompt' in window) return;
  // Safari et Firefox n'ont pas cet événement : le bouton affiche les étapes à suivre.
  afficherInvitationInstallation(true);
}

window.addEventListener('beforeinstallprompt', (evenement) => {
  evenement.preventDefault();
  demandeInstallation = evenement;
  // L'événement n'arrive que si l'application n'est pas installée : elle a pu être désinstallée depuis.
  localStorage.removeItem('test_app_installee');
  afficherInvitationInstallation(true);
});

window.addEventListener('appinstalled', () => {
  localStorage.setItem('test_app_installee', 'oui');
  demandeInstallation = null;
  afficherInvitationInstallation(false);
  afficherMessage("Application installée : ouvrez-la depuis l'écran d'accueil.", 'success');
});

$('btnInstaller').addEventListener('click', installerApplication);
$('btnMasquerInstallation').addEventListener('click', () => {
  sessionStorage.setItem('test_installation_masquee', 'oui');
  afficherInvitationInstallation(false);
});
$('btnFermerInstallation').addEventListener('click', () => $('modaleInstallation').classList.add('hidden'));
$('modaleInstallation').addEventListener('click', (e) => {
  if (e.target === $('modaleInstallation')) $('modaleInstallation').classList.add('hidden');
});
preparerInstallation();

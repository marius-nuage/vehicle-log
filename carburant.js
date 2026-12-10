/**
 * Fuel Management - saisie des services et des approvisionnements.
 * Les opérations passent par la même file d'attente que les trajets : elles sont gardées sur le téléphone
 * et envoyées dès qu'il y a du réseau. Le champ « module » indique au script l'onglet de réponses à remplir.
 */

const formulaireCarburant = $('formulaireCarburant');
const listeVehiculesCarburant = $('vehiculeCarburant');
const champEquipement = $('equipementCarburant');
const boutonEnregistrerCarburant = $('btnEnregistrerCarburant');
const EQUIPEMENT_AUTRE = 'Autre véhicule ou équipement';

function remplirSuggestions(liste, valeurs) {
  liste.innerHTML = '';
  for (const valeur of valeurs || []) {
    const option = document.createElement('option');
    option.value = valeur;
    liste.appendChild(option);
  }
}

function afficherEcranCarburant() {
  if (!session) return;
  remplirListe(listeVehiculesCarburant, session.vehicules.concat(EQUIPEMENT_AUTRE), listeVehiculesCarburant.value);
  const listes = session.carburant || {};
  remplirSuggestions($('listeChauffeurs'), listes.chauffeurs);
  remplirSuggestions($('listeFournisseurs'), listes.fournisseurs);
  remplirSuggestions($('listeProjets'), listes.projets);
  afficherBlocsCarburant();
}

function operationChoisie() {
  const choix = formulaireCarburant.querySelector('input[name="operation"]:checked');
  return choix ? choix.value : '';
}

// Un service et un approvisionnement n'ont aucun champ en commun : seul le bloc de l'opération choisie s'affiche.
function afficherBlocsCarburant() {
  const operation = operationChoisie();
  $('blocService').classList.toggle('hidden', operation !== 'service');
  $('blocApprovisionnement').classList.toggle('hidden', operation !== 'approvisionnement');
  champEquipement.classList.toggle('hidden', listeVehiculesCarburant.value !== EQUIPEMENT_AUTRE);
}

formulaireCarburant.addEventListener('change', (e) => {
  afficherBlocsCarburant();
  const carte = e.target.closest('.carte.en-erreur');
  if (carte) effacerErreur(carte);
});
formulaireCarburant.addEventListener('input', (e) => {
  const carte = e.target.closest('.carte.en-erreur');
  if (carte) effacerErreur(carte);
});

// Dernier compteur connu sur ce téléphone, trajets et pleins confondus.
async function dernierCompteur(vehicule) {
  const releves = (await lireSaisies())
    .filter((s) => s.vehicule === vehicule)
    .map((s) => (s.module === 'carburant' ? Number(s.compteur) : Number(s.kilometrage)))
    .filter((n) => n > 0);
  return Math.max(0, ...releves);
}

function resumeCarburant(saisie) {
  return saisie.operation === 'approvisionnement'
    ? 'Approvisionnement · ' + saisie.quantite + ' L'
    : 'Service carburant · ' + saisie.quantite + ' L';
}

formulaireCarburant.addEventListener('submit', async (e) => {
  e.preventDefault();
  const operation = operationChoisie();
  const champsManquants = [];
  const valeur = (id) => $(id).value.trim();
  let saisie = { operation: operation };

  if (!operation) champsManquants.push(['carteOperation', "Type d'opération", 'Choisissez service ou approvisionnement.']);

  if (operation === 'service') {
    const lieu = formulaireCarburant.querySelector('input[name="lieu"]:checked');
    const choixVehicule = listeVehiculesCarburant.value;
    const vehicule = choixVehicule === EQUIPEMENT_AUTRE ? valeur('equipementCarburant') : choixVehicule;
    const quantite = Number(valeur('quantiteServie').replace(',', '.'));
    const compteur = Number(valeur('compteurCarburant'));
    const chauffeur = valeur('chauffeurCarburant');
    if (!lieu) champsManquants.push(['carteLieu', 'Lieu de service', 'Choisissez Bureau ou Station-service.']);
    if (!vehicule) champsManquants.push(['carteVehiculeCarburant', 'Véhicule ou équipement',
      choixVehicule === EQUIPEMENT_AUTRE ? "Indiquez l'équipement ou l'immatriculation." : 'Choisissez le véhicule.']);
    if (!(quantite > 0) || quantite > 400) champsManquants.push(['carteQuantiteServie', 'Quantité servie', 'Indiquez les litres servis (400 L au plus).']);
    if (!Number.isInteger(compteur) || compteur <= 0) champsManquants.push(['carteCompteur', 'Compteur', 'Nombre entier, sans virgule ni espace.']);
    if (!chauffeur) champsManquants.push(['carteChauffeur', 'Chauffeur ou opérateur', 'Indiquez la personne servie.']);
    saisie = { ...saisie, lieu: lieu ? lieu.value : '', vehicule: vehicule, quantite: quantite, compteur: compteur, chauffeur: chauffeur };
  }

  if (operation === 'approvisionnement') {
    const quantite = Number(valeur('quantiteAppro').replace(',', '.'));
    if (!(quantite > 0)) champsManquants.push(['carteQuantiteAppro', 'Quantité approvisionnée', 'Indiquez les litres reçus.']);
    if (!valeur('fournisseurCarburant')) champsManquants.push(['carteFournisseur', 'Fournisseur', 'Indiquez le fournisseur ou la provenance.']);
    if (!valeur('projetCarburant')) champsManquants.push(['carteProjet', 'Projet impliqué', 'Indiquez le projet.']);
    saisie = {
      ...saisie, quantite: quantite, fournisseur: valeur('fournisseurCarburant'),
      reference: valeur('referenceBon'), projet: valeur('projetCarburant')
    };
  }

  formulaireCarburant.querySelectorAll('.en-erreur').forEach(effacerErreur);
  if (champsManquants.length) {
    signalerChampsManquants(champsManquants);
    return;
  }

  if (operation === 'service') {
    const precedent = await dernierCompteur(saisie.vehicule);
    if (saisie.compteur < precedent &&
        !confirm('Le dernier compteur de ' + saisie.vehicule + ' sur ce téléphone est ' + precedent + '. Confirmer ' + saisie.compteur + ' ?')) {
      return;
    }
  }

  try {
    await enregistrerSaisie({
      ...saisie,
      id: crypto.randomUUID(),
      module: 'carburant',
      code: session.code,
      dateSaisie: new Date().toISOString(),
      conducteur: session.nom,
      statut: STATUT.EN_ATTENTE
    });
  } catch (_) {
    afficherMessage("L'opération n'a pas pu être enregistrée : mémoire du téléphone pleine ?", 'error', 0);
    return;
  }

  // Au bureau, plusieurs véhicules sont servis à la suite : l'opération et le lieu restent cochés.
  const lieu = formulaireCarburant.querySelector('input[name="lieu"]:checked');
  formulaireCarburant.reset();
  formulaireCarburant.querySelector('input[name="operation"][value="' + operation + '"]').checked = true;
  if (lieu) formulaireCarburant.querySelector('input[name="lieu"][value="' + lieu.value + '"]').checked = true;
  afficherBlocsCarburant();
  window.scrollTo({ top: 0, behavior: 'smooth' });
  afficherMessage('Opération enregistrée sur le téléphone.', 'success');
  await rafraichirAffichage();
  if (navigator.onLine) synchroniser(true);
});

/* ═══════════════════════════════════════════════════════════════════════════
   granit-excel.js - Mise à jour trimestrielle du tableau de bord par chiffrier Excel
   MRC du Granit - v4.21

   Module partagé entre la plateforme (navigateur) et l'outil de génération (Node).
   Une seule spécification (SPEC) décrit tous les champs modifiables :
     - buildWorkbook(ExcelJS, D, options)  → génère le chiffrier (une feuille par municipalité
                                             + feuilles MRC, textes, constats MADA, territoire
                                             apprenant), avec protection des cellules.
                                             options.extras = { _mada, _apprenant } ajoute les
                                             fichiers de data/ au même chiffrier.
     - readWorkbook(wb)                     → lit un chiffrier (xlsx-populate) et renvoie les blocs.
     - applyImport(D, parsed)               → calcule les changements, les applique à une copie
                                             de D, recalcule les champs dérivés, signale les erreurs.

   Convention du chiffrier : la colonne A (masquée, verrouillée) porte des marqueurs techniques
     F|<chemin>      ligne « champ » (libellé en B, valeur en C, note en D)
     T|<bloc>        ligne titre d'un tableau
     K|              ligne (masquée) des clés de colonnes du tableau
     H|              ligne d'en-tête du tableau
     R|<clé>         ligne de données (clé = identifiant de l'élément existant, vide = nouvel élément)
     E|              fin du tableau
   Les lignes libres (R| sans clé) permettent d'ajouter des éléments; effacer le nom d'une ligne
   retire l'élément.
   ═══════════════════════════════════════════════════════════════════════════ */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.GranitExcel = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var VERSION = '4.21';
  /* Fichiers de data/ modifiables par le même chiffrier. Ils sont greffés sous ces clés le temps du
     traitement, puis détachés : ils ne sont jamais écrits dans data.json. */
  var EXTRAS = [{ key: '_mada', path: 'data/mada/constats.json', label: 'Constats MADA', indent: 2, eol: '\n' }, { key: '_apprenant', path: 'data/sante/apprenant.json', label: 'Territoire apprenant', indent: 1, eol: '\n' }];
  /* Texte d'un fichier tel qu'il est tenu dans le dépôt (même indentation), pour des commits lisibles. */
  function serialize(key, obj) { var e = EXTRAS.filter(function (x) { return x.key === key; })[0]; return e ? JSON.stringify(obj, null, e.indent) + e.eol : JSON.stringify(obj, null, 2); }
  var PROV = ['reel', 'terrain', 'todo'];
  function compose(D, extras) { var o = {}; Object.keys(D).forEach(function (k) { o[k] = D[k]; }); EXTRAS.forEach(function (e) { if (extras && extras[e.key]) o[e.key] = extras[e.key]; }); return o; }
  var BOOL_ENUM = ['Oui', 'Non'];
  var MUNI_TYPES = ['Ville', 'Municipalité', 'Canton', 'Paroisse'];
  var MUNI_CATS = ['urbain', 'rural', 'rural_eloigne'];
  var CO_STATUS = ['actif', 'reprise', 'nouveau', 'expansion', 'a_completer'];
  var SECTOR_CATS = ['manufacturier', 'primaire', 'commerce', 'tourisme'];
  var TREND3 = ['up', 'down', 'flat'];
  var TREND2 = ['up', 'down'];
  var KPI_SRC = ['valide', 'estim'];
  var SANTE_LEVELS = ['Atout fort', 'Favorable', 'A surveiller', 'Vigilance', 'Priorite'];
  var TOUR_GRANDE = ['Quoi faire', 'Où manger', 'Où dormir', 'Autres commerces et services'];
  var TOUR_CATEG = ['Attrait, activité, événement', 'Commerce', 'Restauration', 'Camping', 'Entreprise de service',
    'Chalet et résidence de tourisme', 'Hôtel et auberge', 'Gîte et B&B', 'Municipalité', 'Parc nationaux'];
  var TOUR_SOUS = ['Plein air été', 'Plein air hiver', 'Événements', "Artisanat et métier d'art",
    "Centre d'interprétation, musée, exposition", 'Circuit et visite guidée', 'Parc nationaux', 'Détente et bien-être',
    'Restaurant', 'Saveur locale (Boulangerie, pâtisserie, boucherie, distillerie, érablière, agrotourisme, etc.)',
    'Épicerie et magasin général', 'Casse-croûte et restauration rapide',
    'Hôtel, motel et auberge', 'Gîte / B&B', 'Chalet et résidence de tourisme', 'Camping et hébergement insolite',
    'Commerces et services'];
  var TOUR_SECTOR = { 'Quoi faire': 'Tourisme · Attraits & activités', 'Où manger': 'Tourisme · Restauration & saveurs',
    'Où dormir': 'Tourisme · Hébergement', 'Autres commerces et services': 'Tourisme · Commerces & services' };
  var TOUR_GRANDE_COLORS = { 'Quoi faire': '#1d7a8a', 'Où manger': '#d97706', 'Où dormir': '#1d6b4f', 'Autres commerces et services': '#7c3aed' };
  var CLIMAT_SECTEURS = [
    { key: 'transp', label: 'Transport', color: '#b45309' },
    { key: 'agri', label: 'Agriculture', color: '#2d7a4f' },
    { key: 'ind', label: 'Industriel', color: '#374151' },
    { key: 'mr', label: 'Matières résiduelles', color: '#0e7490' },
    { key: 'res', label: 'Résidentiel', color: '#d97706' },
    { key: 'ci', label: 'Commercial et institutionnel', color: '#7c3aed' }
  ];

  /* ─── utilitaires de chemin : a.b[code=30030].c[2] ─── */
  function parsePath(p) {
    var segs = [], re = /([^.\[\]]+)|\[([^\]]+)\]/g, m;
    while ((m = re.exec(p))) {
      if (m[1] !== undefined) segs.push({ key: m[1] });
      else {
        var inner = m[2];
        if (/^\d+$/.test(inner)) segs.push({ index: parseInt(inner, 10) });
        else if (inner.indexOf('=') > 0) segs.push({ find: inner.slice(0, inner.indexOf('=')), val: inner.slice(inner.indexOf('=') + 1) });
        else segs.push({ key: inner.replace(/^['"]|['"]$/g, '') });
      }
    }
    return segs;
  }
  function step(obj, s, create) {
    if (obj == null) return undefined;
    if (s.key !== undefined) { if (create && obj[s.key] == null) obj[s.key] = {}; return obj[s.key]; }
    if (s.index !== undefined) { if (create && obj[s.index] == null) obj[s.index] = {}; return obj[s.index]; }
    if (!Array.isArray(obj)) return undefined;
    for (var i = 0; i < obj.length; i++) if (obj[i] && String(obj[i][s.find]) === String(s.val)) return obj[i];
    return undefined;
  }
  function getPath(obj, p) { var segs = parsePath(p), cur = obj; for (var i = 0; i < segs.length; i++) { cur = step(cur, segs[i]); if (cur === undefined) return undefined; } return cur; }
  function setPath(obj, p, v) {
    var segs = parsePath(p), cur = obj;
    for (var i = 0; i < segs.length - 1; i++) { cur = step(cur, segs[i], true); if (cur === undefined) return false; }
    var last = segs[segs.length - 1];
    if (last.key !== undefined) cur[last.key] = v; else if (last.index !== undefined) cur[last.index] = v; else return false;
    return true;
  }

  function clone(o) { return JSON.parse(JSON.stringify(o)); }
  function round(v, d) { if (v == null || v === '') return null; var f = Math.pow(10, d || 0); return Math.round(v * f) / f; }
  function isBlank(v) { return v === null || v === undefined || (typeof v === 'string' && v.trim() === ''); }
  function normText(v) { if (v == null) return ''; return String(v).replace(/\r\n?/g, '\n').trim(); }
  function normKey(s) { return String(s || '').toLowerCase().replace(/\s+/g, ' ').trim(); }
  function pad(n, w) { var s = String(n); while (s.length < w) s = '0' + s; return s; }
  function safeSheetName(n) { return String(n).replace(/[\[\]\*\?\/\\:]/g, '-').slice(0, 31); }

  /* ─── construction de la spécification ─── */
  function fld(path, label, kind, opts) { var o = { path: path, label: label, kind: kind || 'text' }; if (opts) for (var k in opts) o[k] = opts[k]; return o; }
  function col(key, label, kind, opts) { var o = { key: key, label: label, kind: kind || 'text' }; if (opts) for (var k in opts) o[k] = opts[k]; return o; }

  function muniList(D) { return (D.municipalities || []).map(function (m) { return { code: m.code, name: m.name }; }); }
  function sectorNames(D) { return (D.sectors || []).map(function (s) { return s.name; }); }

  var YEAR_FIELD_DEMO = ['2001', '2006', '2011', '2016', '2021', '2025'];

  function buildSpec(D) {
    var sheets = [];
    var munis = muniList(D);
    var muniNames = munis.map(function (m) { return m.name; });

    /* ── MRC - Général ── */
    sheets.push({
      name: 'MRC - Général', kind: 'mrc', intro: 'Informations de période, indicateurs validés, indicateurs clés (KPI), emplois par secteur et historique annuel.',
      blocks: [
        { type: 'fields', title: 'Période de mise à jour', items: [
          fld('meta.quarter', 'Trimestre affiché', 'text', { note: 'ex. T4 2026 - apparaît dans la barre latérale et l\'étiquette de version' }),
          fld('meta.updatedBy', 'Mis à jour par', 'text'),
          fld('meta.updatedDate', 'Date de mise à jour', 'text', { note: 'AAAA-MM-JJ - remplie automatiquement à l\'importation si laissée vide' })
        ] },
        { type: 'fields', title: 'Indicateurs validés (sources officielles)', items: [
          fld('meta.validatedIndicators.population_decret_2026', 'Population - décret MAMH', 'int', { note: 'habitants' }),
          fld('meta.validatedIndicators.population_isq_2025', 'Population - estimation ISQ', 'int', { note: 'habitants' }),
          fld('meta.validatedIndicators.part_0_19_pct', 'Part des 0-19 ans', 'num', { decimals: 1, note: '%' }),
          fld('meta.validatedIndicators.part_20_64_pct', 'Part des 20-64 ans', 'num', { decimals: 1, note: '%' }),
          fld('meta.validatedIndicators.part_65plus_pct', 'Part des 65 ans et plus', 'num', { decimals: 1, note: '% - affiché dans le bandeau de l\'aperçu' }),
          fld('meta.validatedIndicators.travailleurs_25_64_2024', 'Travailleurs de 25-64 ans', 'int'),
          fld('meta.validatedIndicators.taux_travailleurs_2024_pct', 'Taux de travailleurs 25-64 ans', 'num', { decimals: 1, note: '%' }),
          fld('meta.validatedIndicators.revenu_emploi_median_25_64_2024', 'Revenu d\'emploi médian 25-64 ans', 'int', { note: '$' }),
          fld('meta.validatedIndicators.revenu_emploi_median_qc_2024', 'Revenu d\'emploi médian - Québec', 'int', { note: '$' }),
          fld('meta.validatedIndicators.revenu_disponible_par_habitant_2023', 'Revenu disponible par habitant', 'int', { note: '$' }),
          fld('meta.validatedIndicators.revenu_median_menages_apres_impot_2020', 'Revenu médian des ménages après impôt', 'int', { note: '$' }),
          fld('meta.validatedIndicators.revenu_total_median_18plus_2020', 'Revenu total médian 18 ans et plus', 'int', { note: '$' }),
          fld('meta.validatedIndicators.taux_faible_revenu_familles_2023_pct', 'Taux de faible revenu des familles', 'num', { decimals: 1, note: '% - affiché dans le bandeau de l\'aperçu' }),
          fld('meta.validatedIndicators.valeur_fonciere_moy_unifamiliale_2026', 'Valeur foncière moyenne - unifamiliale', 'int', { note: '$' }),
          fld('meta.validatedIndicators.permis_batir_2024_kdollars', 'Permis de bâtir - valeur totale', 'int', { note: 'milliers de $' }),
          fld('meta.validatedIndicators.superficie_terrestre_km2_2026', 'Superficie terrestre', 'num', { decimals: 1, note: 'km²' }),
          fld('meta.validatedIndicators.source', 'Source des indicateurs validés', 'text')
        ] },
        { type: 'table', id: 'kpis', title: 'Indicateurs clés (KPI) de l\'aperçu économique', path: 'kpis', keyOf: function (k, i) { return 'k' + i; },
          columns: [col('label', 'Indicateur', 'text', { width: 30 }), col('value', 'Valeur affichée', 'text', { width: 16 }), col('unit', 'Unité / source', 'text', { width: 36 }),
            col('delta', 'Variation affichée', 'text', { width: 30 }), col('trend', 'Tendance', 'enum', { enum: TREND3, width: 11 }), col('src', 'Statut', 'enum', { enum: KPI_SRC, width: 10 })],
          allowAdd: false, note: 'Les valeurs sont des textes affichés tels quels (ex. « 21 935 », « 50 800 $ »). Tendance : up = hausse, down = baisse, flat = stable.' },
        { type: 'table', id: 'sectors', title: 'Emplois estimés par secteur', path: 'sectors', keyOf: function (s) { return s.id; },
          columns: [col('name', 'Secteur', 'text', { width: 30, required: true }), col('jobs', 'Emplois', 'int', { width: 10, blankAs: 0 }), col('trend', 'Variation affichée', 'text', { width: 14 }),
            col('dir', 'Sens', 'enum', { enum: TREND2, width: 9 }), col('cat', 'Catégorie', 'enum', { enum: SECTOR_CATS, width: 14 }), col('desc', 'Description', 'text', { width: 70 })],
          allowAdd: true, spare: 2, newItem: function (D2, rows) { var n = (D2.sectors || []).length + 1; return { id: 's' + n, name: '', jobs: 0, trend: '', dir: 'up', cat: 'commerce', icon: 's' + n, desc: '' }; },
          note: 'Les emplois par secteur sont des estimations. Le nom du secteur est utilisé pour relier les entreprises; renommer un secteur renomme automatiquement le secteur des entreprises liées.' },
        { type: 'table', id: 'trends', title: 'Historique annuel (tendances économiques)', custom: 'trends',
          columns: [col('year', 'Année', 'text', { width: 10, required: true }), col('totalJobs', 'Emplois totaux', 'int', { width: 14 }), col('newBiz', 'Nouvelles entreprises', 'int', { width: 18 }),
            col('permitsMk', 'Permis de bâtir (M$)', 'num', { decimals: 1, width: 18 })].concat(Object.keys((D.trends && D.trends.bySector) || {}).map(function (k) { return col('sec:' + k, 'Emplois - ' + k, 'int', { width: 18 }); })),
          allowAdd: true, spare: 3, note: 'Une ligne par année. Pour ajouter une année, utilisez une ligne libre. Les colonnes « Emplois - … » alimentent le graphique multi-secteurs.' }
      ]
    });

    /* ── MRC - Aménagement ── */
    var am = D.amenagement || {};
    sheets.push({
      name: 'MRC - Aménagement', kind: 'mrc', intro: 'Permis de bâtir, affectation du territoire et conversions résidence / villégiature.',
      blocks: [
        { type: 'table', id: 'amPermits', title: 'Permis de bâtir - valeur annuelle', custom: 'amPermits',
          columns: [col('year', 'Année', 'text', { width: 10, required: true }), col('totalMk', 'Valeur totale (M$)', 'num', { decimals: 1, width: 18 })], allowAdd: true, spare: 3 },
        { type: 'fields', title: 'Permis de bâtir - source', items: [fld('amenagement.permits.source', 'Source affichée', 'text')] },
        { type: 'table', id: 'amByType', title: 'Permis de bâtir - répartition par type (dernière année)', path: 'amenagement.permits.byType', keyOf: function (r, i) { return 'p' + i; },
          columns: [col('type', 'Type', 'text', { width: 30, required: true }), col('mk', 'Valeur (M$)', 'num', { decimals: 1, width: 12 }), col('pct', 'Part (%)', 'int', { width: 10 }), col('est', 'Estimation ?', 'bool', { width: 12 })],
          allowAdd: true, spare: 2, newItem: function () { return { type: '', mk: 0, pct: 0, est: true }; } },
        { type: 'fields', title: 'Affectation du territoire', items: [
          fld('amenagement.landUse.totalKm2', 'Superficie totale', 'int', { note: 'km²' }), fld('amenagement.landUse.totalHa', 'Superficie totale', 'int', { note: 'ha' }),
          fld('amenagement.landUse.estriePct', 'Part de l\'Estrie', 'num', { decimals: 1, note: '%' }), fld('amenagement.landUse.affectationSource', 'Source de la répartition', 'text')] },
        { type: 'table', id: 'amConfirmed', title: 'Affectation - données confirmées', path: 'amenagement.landUse.confirmed', keyOf: function (r, i) { return 'c' + i; },
          columns: [col('label', 'Donnée', 'text', { width: 30, required: true }), col('ha', 'Hectares', 'int', { width: 12 }), col('note', 'Note / source', 'text', { width: 60 }), col('real', 'Donnée réelle ?', 'bool', { width: 14 })],
          allowAdd: true, spare: 2, newItem: function () { return { label: '', ha: 0, note: '', real: true }; } },
        { type: 'table', id: 'amAffect', title: 'Affectation - répartition schématique', path: 'amenagement.landUse.affectation', keyOf: function (r, i) { return 'a' + i; },
          columns: [col('label', 'Affectation', 'text', { width: 30, required: true }), col('ha', 'Hectares', 'int', { width: 12 }), col('pct', 'Part (%)', 'num', { decimals: 1, width: 10 })],
          allowAdd: false, note: 'Les couleurs du graphique sont conservées automatiquement.' },
        { type: 'table', id: 'amConv', title: 'Conversions résidence ↔ villégiature (nombre par année)', custom: 'amConv',
          columns: [col('year', 'Année', 'text', { width: 10, required: true }), col('chaletToResidence', 'Chalet → résidence', 'int', { width: 18 }), col('residenceToChalet', 'Résidence → chalet', 'int', { width: 18 })], allowAdd: true, spare: 3 },
        { type: 'fields', title: 'Conversions - source', items: [fld('amenagement.conversion.source', 'Source affichée', 'text')] },
        { type: 'table', id: 'amConvMuni', title: 'Conversions - lecture par municipalité', path: 'amenagement.conversion.byMuni', keyOf: function (r) { return r.name; },
          columns: [col('name', 'Municipalité', 'enum', { enum: muniNames, width: 26, required: true }), col('villegiature', 'Villégiature', 'enum', { enum: ['Élevée', 'Moyenne', 'Faible'], width: 12 }),
            col('net', 'Tendance nette', 'text', { width: 24 }), col('note', 'Note', 'text', { width: 50 })],
          allowAdd: true, spare: 3, newItem: function () { return { name: '', villegiature: 'Moyenne', net: 'Stable', note: '' }; } }
      ]
    });

    /* ── MRC - Santé ── */
    sheets.push({
      name: 'MRC - Santé', kind: 'mrc', intro: 'Déterminants de la santé des populations, leviers d\'action et liens entre les piliers.',
      blocks: [
        { type: 'table', id: 'sante', title: 'Déterminants de la santé', path: 'sante.determinants', keyOf: function (d) { return d.id; },
          columns: [col('name', 'Déterminant', 'text', { width: 30, required: true }), col('score', 'Score /100', 'int', { width: 10, min: 0, max: 100 }),
            col('level', 'Niveau', 'enum', { enum: SANTE_LEVELS, width: 13 }), col('source', 'Pilier source', 'text', { width: 24 }),
            col('indicator', 'Indicateur (texte affiché)', 'text', { width: 70 }), col('link', 'Lien avec la santé (texte affiché)', 'text', { width: 70 }), col('real', 'Donnée réelle ?', 'bool', { width: 12 })],
          allowAdd: false, note: 'L\'indice composite est recalculé automatiquement à partir des scores.' }
      ]
    });

    /* ── MRC - Économie (LGP) ── */
    var lgpNum = [col('empN', 'Emplois', 'int', { width: 10 }), col('empP', 'Emplois (%)', 'int', { width: 11 }), col('etN', 'Établissements', 'int', { width: 14 }), col('etP', 'Établ. (%)', 'int', { width: 10 }),
      col('pibN', 'PIB (M$)', 'int', { width: 10 }), col('pibP', 'PIB (%)', 'int', { width: 9 }), col('venN', 'Ventes (M$)', 'int', { width: 11 }), col('venP', 'Ventes (%)', 'int', { width: 10 })];
    sheets.push({
      name: 'MRC - Économie (LGP)', kind: 'mrc', intro: 'Portrait industriel officiel (LGP / Table des MRC de l\'Estrie).',
      blocks: [
        { type: 'fields', title: 'Agrégats du portrait industriel', items: [
          fld('portraitLGP.agregats.etablissements', 'Établissements', 'int'), fld('portraitLGP.agregats.emplois', 'Emplois industriels', 'int'),
          fld('portraitLGP.agregats.pibMk', 'PIB', 'int', { note: 'M$' }), fld('portraitLGP.agregats.ventesMk', 'Ventes', 'int', { note: 'M$' }),
          fld('portraitLGP.agregats.grandsEtab250plus', 'Grands établissements (250 et plus)', 'int'), fld('portraitLGP.source', 'Source affichée', 'text')] },
        { type: 'table', id: 'lgpTailleEtab', title: 'Établissements par taille (%)', path: 'portraitLGP.tailleEtab', keyOf: function (r, i) { return 't' + i; }, columns: [col('label', 'Taille', 'text', { width: 22, required: true }), col('pct', 'Part (%)', 'num', { decimals: 1, width: 10 })], allowAdd: false },
        { type: 'table', id: 'lgpTailleEmp', title: 'Emplois par taille d\'établissement (%)', path: 'portraitLGP.tailleEmplois', keyOf: function (r, i) { return 't' + i; }, columns: [col('label', 'Taille', 'text', { width: 22, required: true }), col('pct', 'Part (%)', 'num', { decimals: 1, width: 10 })], allowAdd: false },
        { type: 'table', id: 'lgpSplit', title: 'Répartition par secteur (%)', path: 'portraitLGP.secteurSplit', keyOf: function (r, i) { return 's' + i; }, columns: [col('label', 'Secteur', 'text', { width: 22, required: true }), col('pct', 'Part (%)', 'num', { decimals: 1, width: 10 })], allowAdd: false },
        { type: 'table', id: 'lgpGrandes', title: 'Grandes industries', path: 'portraitLGP.grandesIndustries', keyOf: function (r) { return r.nom; },
          columns: [col('nom', 'Industrie', 'text', { width: 44, required: true })].concat(lgpNum), allowAdd: true, spare: 2, newItem: function () { return { nom: '', empN: 0, empP: 0, etN: 0, etP: 0, pibN: 0, pibP: 0, venN: 0, venP: 0 }; } },
        { type: 'table', id: 'lgpPiliers', title: 'Piliers (codes SCIAN)', path: 'portraitLGP.piliers', keyOf: function (r) { return r.scian; },
          columns: [col('scian', 'SCIAN', 'text', { width: 8, required: true }), col('nom', 'Industrie', 'text', { width: 44, required: true })].concat(lgpNum), allowAdd: true, spare: 2, newItem: function () { return { scian: '', nom: '', empN: 0, empP: 0, etN: 0, etP: 0, pibN: 0, pibP: 0, venN: 0, venP: 0 }; } },
        { type: 'table', id: 'lgpDistEstrie', title: 'Industries distinctives - indice vs Estrie', path: 'portraitLGP.distinctifsEstrie', keyOf: function (r) { return r.nom; }, columns: [col('nom', 'Industrie', 'text', { width: 44, required: true }), col('indice', 'Indice', 'num', { decimals: 1, width: 10 })], allowAdd: true, spare: 2, newItem: function () { return { nom: '', indice: 0 }; } },
        { type: 'table', id: 'lgpDistQc', title: 'Industries distinctives - indice vs Québec', path: 'portraitLGP.distinctifsQuebec', keyOf: function (r) { return r.nom; }, columns: [col('nom', 'Industrie', 'text', { width: 44, required: true }), col('indice', 'Indice', 'num', { decimals: 1, width: 10 })], allowAdd: true, spare: 2, newItem: function () { return { nom: '', indice: 0 }; } },
        { type: 'table', id: 'lgpEmployeurs', title: 'Grands employeurs', path: 'portraitLGP.grandsEmployeurs', keyOf: function (r) { return r.nom; },
          columns: [col('nom', 'Employeur', 'text', { width: 34, required: true }), col('cat', 'Catégorie d\'emplois', 'text', { width: 14 }), col('industrie', 'Industrie', 'text', { width: 36 }), col('scian', 'Secteur SCIAN', 'text', { width: 36 })], allowAdd: true, spare: 3, newItem: function () { return { nom: '', cat: '', industrie: '', scian: '' }; } }
      ]
    });

    /* ── MRC - Main-d'œuvre ── */
    sheets.push({
      name: 'MRC - Main-d\'œuvre', kind: 'mrc', intro: 'Bassin de main-d\'œuvre, scolarité et relève.',
      blocks: [
        { type: 'fields', title: 'Généralités', items: [fld('mainOeuvre.annee', 'Année de référence', 'text'), fld('mainOeuvre.source', 'Source affichée', 'text'), fld('mainOeuvre.constat', 'Constat (texte affiché)', 'text'),
          fld('mainOeuvre.education.note', 'Scolarité - note', 'text'), fld('mainOeuvre.etudiants.note', 'Relève - note', 'text')] },
        { type: 'table', id: 'moInd', title: 'Indicateurs de main-d\'œuvre', path: 'mainOeuvre.indicateurs', keyOf: function (r, i) { return 'i' + i; },
          columns: [col('label', 'Indicateur', 'text', { width: 32, required: true }), col('value', 'Valeur affichée', 'text', { width: 14 }), col('unit', 'Unité / source', 'text', { width: 44 }), col('real', 'Donnée réelle ?', 'bool', { width: 12 })],
          allowAdd: true, spare: 2, newItem: function () { return { label: '', value: '', unit: '', real: true }; } },
        { type: 'table', id: 'moEdu', title: 'Scolarité (population de 25-64 ans)', path: 'mainOeuvre.education.items', keyOf: function (r, i) { return 'e' + i; },
          columns: [col('label', 'Indicateur', 'text', { width: 44, required: true }), col('granit', 'Granit (%)', 'int', { width: 10 }), col('estrie', 'Estrie (%)', 'int', { width: 10 }), col('comment', 'Commentaire', 'text', { width: 60 })],
          allowAdd: true, spare: 2, newItem: function () { return { label: '', granit: 0, estrie: 0, comment: '' }; } },
        { type: 'table', id: 'moEtu', title: 'Relève et formation', path: 'mainOeuvre.etudiants.items', keyOf: function (r, i) { return 's' + i; },
          columns: [col('label', 'Cohorte', 'text', { width: 40, required: true }), col('value', 'Valeur affichée', 'text', { width: 16 }), col('sub', 'Précision', 'text', { width: 60 })],
          allowAdd: true, spare: 2, newItem: function () { return { label: '', value: '', sub: '' }; } }
      ]
    });

    /* ── MRC - Tourisme ── */
    var memberCols = [col('nom', 'Nom du membre', 'text', { width: 40, required: true }), col('categorie', 'Catégorie', 'enum', { enum: TOUR_CATEG, width: 26 }), col('grande', 'Grande section', 'enum', { enum: TOUR_GRANDE, width: 26 }),
      col('sous', 'Sous-section', 'enum', { enum: TOUR_SOUS, width: 34 }), col('responsable', 'Responsable', 'text', { width: 22 }), col('tel', 'Téléphone', 'text', { width: 14 }), col('courriel', 'Courriel', 'text', { width: 28 }),
      col('chHotel', 'Chambres (hôtel)', 'int', { width: 10, blankAs: 0 }), col('chGite', 'Chambres (gîte)', 'int', { width: 10, blankAs: 0 }), col('camping', 'Empl. camping', 'int', { width: 10, blankAs: 0 }), col('chalets', 'Chalets', 'int', { width: 9, blankAs: 0 }), col('employes', 'Employés (texte)', 'text', { width: 18 })];
    sheets.push({
      name: 'MRC - Tourisme', kind: 'mrc', intro: 'Paramètres du volet tourisme. Les membres situés dans la MRC se saisissent dans la feuille de leur municipalité; les totaux par municipalité et par catégorie sont recalculés automatiquement.',
      blocks: [
        { type: 'fields', title: 'Généralités', items: [fld('tourisme.annee', 'Année du guide', 'text', { note: 'utilisée dans la description des membres' }), fld('tourisme.source', 'Source affichée', 'text'), fld('tourisme.note', 'Note affichée', 'text')] },
        { type: 'table', id: 'tourHors', title: 'Membres situés hors de la MRC', custom: 'tourHors',
          columns: [col('muni', 'Municipalité (hors MRC)', 'text', { width: 22, required: true })].concat(memberCols), allowAdd: true, spare: 5 }
      ]
    });

    /* ── MRC - Logements ── */
    sheets.push({
      name: 'MRC - Logements', kind: 'mrc', intro: 'Agrégats territoriaux du volet logements et services de garde. Le parc total de logements est la somme des municipalités.',
      blocks: [
        { type: 'fields', title: 'Agrégats', items: [fld('logements.annee', 'Année de référence', 'text'), fld('logements.agregats.menagesLocataires', 'Ménages locataires', 'int'),
          fld('logements.agregats.logementsSociaux', 'Logements sociaux et communautaires', 'int'), fld('logements.agregats.tauxInoccupation', 'Taux d\'inoccupation', 'num', { decimals: 1, note: '% - laisser vide si non publié' }),
          fld('logements.agregats.garderiesInstallations', 'Installations (CPE + garderies)', 'int'), fld('logements.agregats.placesGardeTotal', 'Places en service de garde - total', 'int'),
          fld('logements.agregats.placesMilieuFamilial', 'Places en milieu familial', 'int'),
          fld('logements.agregats.enfantsEnAttente', 'Enfants en attente d\'une place - territoire du Granit', 'int', { note: 'laisser vide si non obtenu du bureau coordonnateur ou du ministère' }),
          fld('logements.agregats.enfantsEnAttenteDate', 'Enfants en attente - date et source', 'text'), fld('logements.source', 'Source affichée', 'text')] }
      ]
    });

    /* ── MRC - Climat ── */
    var K = D.climat || {};
    sheets.push({
      name: 'MRC - Climat', kind: 'mrc', intro: 'Inventaire des émissions de GES. Les émissions par municipalité se saisissent dans chaque feuille municipale; les totaux par secteur, par habitant et les parts sont recalculés automatiquement.',
      blocks: [
        { type: 'fields', title: 'Inventaire - paramètres', items: [fld('climat.annee', 'Année de référence', 'text'), fld('climat.statut', 'Statut des données', 'text'), fld('climat.source', 'Source affichée', 'text'),
          fld('climat.agregats.biogeniques', 'Émissions biogéniques', 'num', { decimals: 1, note: 'tCO₂éq' }), fld('climat.agregats.incertitudePct', 'Incertitude', 'num', { decimals: 2, note: '%' }), fld('climat.agregats.incertitudeAbs', 'Incertitude absolue', 'num', { decimals: 1, note: 'tCO₂éq' }),
          fld('climat.agregats.grandsEmetteurs', 'Grands émetteurs', 'int'), fld('climat.agregats.gazNaturelGJ', 'Gaz naturel', 'num', { decimals: 1, note: 'GJ' }), fld('climat.agregats.litresLiquides', 'Combustibles liquides', 'int', { note: 'litres' }),
          fld('climat.agregats.litresParHab', 'Litres par habitant', 'int'), fld('climat.agregats.elecGWh', 'Électricité', 'num', { decimals: 1, note: 'GWh' }), fld('climat.agregats.vehiculesImmat', 'Véhicules immatriculés', 'int'),
          fld('climat.agregats.vehiculesParHab', 'Véhicules par habitant', 'num', { decimals: 2 }), fld('climat.agregats.mazoutT', 'Mazout - émissions', 'num', { decimals: 1, note: 'tCO₂éq' }), fld('climat.agregats.mazoutL', 'Mazout - volume', 'int', { note: 'litres' })] },
        { type: 'fields', title: 'Transport', items: [fld('climat.transport.litres', 'Carburants routiers', 'int', { note: 'litres' }), fld('climat.transport.vehiculesTotal', 'Véhicules', 'int'), fld('climat.transport.note', 'Note affichée', 'text')] },
        { type: 'table', id: 'clTrTypes', title: 'Transport - par type de véhicule', path: 'climat.transport.types', keyOf: function (r) { return r.l; },
          columns: [col('l', 'Type', 'text', { width: 30, required: true }), col('t', 'tCO₂éq', 'num', { decimals: 1, width: 12 }), col('pct', 'Part (%)', 'num', { decimals: 1, width: 10 }), col('litres', 'Litres', 'int', { width: 12 }), col('nb', 'Nombre', 'int', { width: 10 })], allowAdd: false },
        { type: 'table', id: 'clTrHors', title: 'Transport - hors route', path: 'climat.transport.horsRoute', keyOf: function (r) { return r.l; }, columns: [col('l', 'Type', 'text', { width: 30, required: true }), col('nb', 'Nombre', 'int', { width: 10 })], allowAdd: true, spare: 2, newItem: function () { return { l: '', nb: 0 }; } },
        { type: 'fields', title: 'Bâtiments', items: [fld('climat.batiments.total', 'Bâtiments - total', 'num', { decimals: 2, note: 'tCO₂éq' }), fld('climat.batiments.partMrc', 'Bâtiments - part de la MRC', 'num', { decimals: 1, note: '%' }), fld('climat.batiments.elecT', 'Électricité - émissions', 'num', { decimals: 1, note: 'tCO₂éq' }), fld('climat.batiments.gazNaturel', 'Gaz naturel - mention', 'text'), fld('climat.batiments.cible', 'Cible (texte affiché)', 'text')] },
        { type: 'table', id: 'clBatSrc', title: 'Bâtiments - par source d\'énergie', path: 'climat.batiments.sources', keyOf: function (r) { return r.l; },
          columns: [col('l', 'Source', 'text', { width: 26, required: true }), col('t', 'tCO₂éq', 'num', { decimals: 1, width: 12 }), col('qte', 'Quantité', 'num', { decimals: 1, width: 14 }), col('u', 'Unité', 'text', { width: 10 })], allowAdd: false },
        { type: 'table', id: 'clBatSect', title: 'Bâtiments - par secteur', path: 'climat.batiments.parSecteur', keyOf: function (r) { return r.l; },
          columns: [col('l', 'Secteur', 'text', { width: 26, required: true }), col('t', 'tCO₂éq', 'num', { decimals: 1, width: 12 }), col('surf', 'Surface (m²)', 'num', { decimals: 1, width: 14 }), col('elec', 'Électricité (MWh)', 'num', { decimals: 1, width: 14 })], allowAdd: false },
        { type: 'fields', title: 'Agriculture', items: [fld('climat.agriculture.azoteKg', 'Azote épandu', 'num', { decimals: 1, note: 'kg' }), fld('climat.agriculture.note', 'Note affichée', 'text')] },
        { type: 'table', id: 'clAgSrc', title: 'Agriculture - par source', path: 'climat.agriculture.sources', keyOf: function (r) { return r.l; }, columns: [col('l', 'Source', 'text', { width: 34, required: true }), col('t', 'tCO₂éq', 'num', { decimals: 1, width: 12 }), col('pct', 'Part (%)', 'num', { decimals: 1, width: 10 })], allowAdd: false },
        { type: 'table', id: 'clAgCult', title: 'Agriculture - cultures (hectares)', path: 'climat.agriculture.cultures', keyOf: function (r) { return r.l; }, columns: [col('l', 'Culture', 'text', { width: 34, required: true }), col('ha', 'Hectares', 'num', { decimals: 1, width: 12 })], allowAdd: false },
        { type: 'fields', title: 'Matières résiduelles', items: [fld('climat.matieres.site', 'Site d\'enfouissement', 'text'), fld('climat.matieres.captage', 'Captage du biogaz', 'num', { decimals: 1, note: '%' }), fld('climat.matieres.oxydation', 'Oxydation', 'num', { decimals: 1, note: '%' }), fld('climat.matieres.destruction', 'Destruction', 'num', { decimals: 1, note: '%' }),
          fld('climat.matieres.tonnage2023.res', 'Tonnage résidentiel', 'int', { note: 't' }), fld('climat.matieres.tonnage2023.ici', 'Tonnage ICI', 'int', { note: 't' }), fld('climat.matieres.tonnage2023.crd', 'Tonnage CRD', 'int', { note: 't' }), fld('climat.matieres.tonnage2023.tot', 'Tonnage total', 'int', { note: 't' }), fld('climat.matieres.note', 'Note affichée', 'text')] },
        { type: 'table', id: 'clMatProv', title: 'Matières résiduelles - par provenance', path: 'climat.matieres.parProvenance', keyOf: function (r) { return r.l; }, columns: [col('l', 'Provenance', 'text', { width: 30, required: true }), col('t', 'tCO₂éq', 'num', { decimals: 1, width: 12 })], allowAdd: false }
      ]
    });

    /* ═══════════ v4.21 : sections ajoutées ═══════════
       Textes d'analyse, collaborations, leviers et liens du pilier Santé, repères de revenu, compléments
       logements et climat, puis les deux fichiers de data/ (constats MADA, territoire apprenant). Un bloc
       n'est créé que si la donnée existe : un data.json plus ancien produit simplement moins de feuilles. */
    var colSeq = 0;
    function ix(p) { return function (r, i) { return p + i; }; }
    function sheetByName(n) { return sheets.filter(function (s) { return s.name === n; })[0]; }
    function isArr(p) { return Array.isArray(getPath(D, p)); }
    function txts(title, defs, note) {
      var items = defs.filter(function (d) { var v = getPath(D, d[0]); return typeof v === 'string' || typeof v === 'number' || (d[3] && v == null && getPath(D, d[0].replace(/\.[^.]+$/, '')) != null); })
        .map(function (d) { return fld(d[0], d[1], d[3] || 'text', d[2] ? { note: d[2] } : null); });
      return items.length ? { type: 'fields', title: title, items: items, note: note } : null;
    }
    function tbl(def) { if (def.custom === 'dict') return getPath(D, def.path) && typeof getPath(D, def.path) === 'object' ? def : null; return isArr(def.path) ? def : null; }
    function strs(id, title, path, label, opts) {
      var d = { type: 'table', id: id, title: title, path: path, scalar: true, keyOf: ix('v'), columns: [col('v', label, 'text', { width: (opts && opts.width) || 100, required: true })], allowAdd: !(opts && opts.fixed), spare: 2, newItem: function () { return { v: '' }; } };
      if (opts && opts.note) d.note = opts.note; return tbl(d);
    }
    function pushAll(sheet, blocks) { blocks.forEach(function (b) { if (b) sheet.blocks.push(b); }); }
    var LIST_NOTE = 'Cellules à plusieurs éléments : un élément par ligne dans la cellule (Alt+Entrée).';
    var detIds = ((D.sante && D.sante.determinants) || []).map(function (d) { return d.id; });
    var DET_NOTE = detIds.length ? ' Identifiants des déterminants : ' + detIds[0] + ' à ' + detIds[detIds.length - 1] + ' (voir le tableau « Déterminants de la santé »).' : '';

    /* ── MRC - Plans (v4.29) : vue « Plans et stratégie » du pilier Aménagement ── */
    if (D.plans) sheets.push({
      name: 'MRC - Plans', kind: 'mrc', intro: 'Vue « Plans et stratégie » du pilier Aménagement : planification stratégique, outils de planification liés au territoire et repères annuels du service.',
      blocks: [
        { type: 'fields', title: 'Planification stratégique', items: [fld('plans.strategie.titre', 'Titre affiché', 'text'), fld('plans.strategie.annee', 'Année du bilan', 'text'), fld('plans.strategie.total', 'Actions réalisées ou avancées - total', 'int'),
          fld('plans.strategie.adoption', 'Note affichée (adoption, mise à jour)', 'text'), fld('plans.strategie.source', 'Source affichée', 'text')] },
        { type: 'table', id: 'plAxes', title: 'Planification stratégique - actions par axe', path: 'plans.strategie.axes', keyOf: ix('x'),
          columns: [col('label', 'Axe', 'text', { width: 62, required: true }), col('actions', 'Actions réalisées ou avancées', 'int', { width: 18 }), col('pilier', 'Pilier de la plateforme', 'enum', { enum: ['eco', 'am', 'sa'], width: 14 })],
          allowAdd: true, spare: 2, newItem: function () { return { label: '', actions: 0, pilier: '' }; }, note: 'Pilier : eco, am ou sa. L\'axe marqué « am » est mis en évidence dans la vue. Laisser vide si l\'axe ne correspond à aucun pilier.' },
        { type: 'table', id: 'plOutils', title: 'Outils de planification liés au territoire', path: 'plans.outils', keyOf: ix('o'),
          columns: [col('nom', 'Outil', 'text', { width: 44, required: true }), col('statut', 'État', 'text', { width: 22 }), col('fait', 'Repère (texte affiché)', 'text', { width: 70 }), col('determinants', 'Déterminants touchés', 'list', { width: 26 }),
            col('vue', 'Vue liée (identifiant)', 'text', { width: 16 }), col('vueLabel', 'Libellé du lien', 'text', { width: 26 })],
          allowAdd: true, spare: 3, newItem: function () { return { nom: '', statut: '', fait: '', determinants: [], vue: '', vueLabel: '' }; },
          note: LIST_NOTE + ' Déterminants : écrire le nom affiché (ex. Logement, Géographie). Un état contenant « révision » ou « élaboration » change la couleur de la pastille. Vue liée : identifiant d\'une vue de la plateforme (ex. am-land, am-climat, eco-mada), ou vide.' },
        { type: 'fields', title: 'Outils de planification - source', items: [fld('plans.outilsSource', 'Source affichée', 'text')] },
        { type: 'fields', title: 'Le service - paramètres', items: [fld('plans.service.annee', 'Année', 'text'), fld('plans.service.source', 'Source affichée', 'text')] },
        { type: 'table', id: 'plService', title: 'Le service - repères de l\'année', path: 'plans.service.items', keyOf: ix('s'),
          columns: [col('v', 'Valeur (telle qu\'affichée)', 'text', { width: 16, required: true }), col('l', 'Libellé', 'text', { width: 62 }), col('d', 'Service', 'text', { width: 18 })],
          allowAdd: true, spare: 3, newItem: function () { return { v: '', l: '', d: '' }; } },
        { type: 'fields', title: 'Renvoi au site de la MRC', items: [fld('plans.ailleurs.texte', 'Texte affiché', 'text'), fld('plans.ailleurs.libelle', 'Libellé du lien', 'text'), fld('plans.ailleurs.url', 'Adresse (https://…)', 'text')] }
      ]
    });

    /* ── MRC - Accès aux soins (v4.32) : vues « Accès aux soins et distances » et « Vue d'ensemble » du pilier Santé ── */
    if (D.sante && D.sante.acces) sheets.push({
      name: 'MRC - Accès aux soins', kind: 'mrc', intro: 'Installations du réseau de la santé sur le territoire et passerelles entre le pilier Santé et les autres piliers. Les distances par municipalité sont calculées par la plateforme à partir des coordonnées saisies ici.',
      blocks: [
        { type: 'fields', title: 'Installations - source', items: [fld('sante.acces.maj', 'Version du fichier source (AAAA-MM-JJ)', 'text'), fld('sante.acces.source', 'Source affichée', 'text'), fld('sante.acces.note', 'Note affichée', 'text')] },
        { type: 'table', id: 'acInstallations', title: 'Installations du réseau', path: 'sante.acces.installations', keyOf: ix('i'),
          columns: [col('nom', 'Installation', 'text', { width: 54, required: true }), col('muni', 'Municipalité', 'text', { width: 20 }), col('adresse', 'Adresse', 'text', { width: 26 }),
            col('missions', 'Services offerts', 'list', { width: 50 }), col('lon', 'Longitude', 'num', { decimals: 4, width: 12 }), col('lat', 'Latitude', 'num', { decimals: 4, width: 12 }),
            col('hopital', 'Hôpital', 'bool', { width: 10 }), col('clsc', 'Point de service de CLSC', 'bool', { width: 12 })],
          allowAdd: true, spare: 3, newItem: function () { return { nom: '', muni: '', adresse: '', missions: [], lon: null, lat: null, hopital: false, clsc: false }; },
          note: LIST_NOTE + ' Une seule installation porte la mention Hôpital : c\'est d\'elle que partent les distances. Les lignes marquées CLSC servent au calcul du point de service le plus proche. Coordonnées en degrés décimaux (longitude négative au Québec).' },
        { type: 'table', id: 'saPasserelles', title: 'Passerelles avec les autres piliers', path: 'sante.passerelles', keyOf: ix('p'),
          columns: [col('det', 'Déterminant (identifiant)', 'text', { width: 16, required: true }), col('texte', 'Texte affiché', 'text', { width: 80 }), col('vue', 'Vue liée (identifiant)', 'text', { width: 18 }), col('vueLabel', 'Libellé du lien', 'text', { width: 28 })],
          allowAdd: true, spare: 3, newItem: function () { return { det: '', texte: '', vue: '', vueLabel: '' }; },
          note: 'Déterminant : identifiant de dss01 à dss17, dans l\'ordre du portrait. Le texte peut contenir des valeurs liées entre accolades doubles, par exemple {{population}}; la liste des jetons est dans la Légende, bloc « Valeurs liées ».' }
      ]
    });

    /* ── compléments des feuilles existantes ── */
    pushAll(sheetByName('MRC - Général'), [
      txts('Repères de revenu - paramètres', [['reperesRevenu.annee', 'Année de référence'], ['reperesRevenu.seuilMfrUnePersonne', 'Seuil de la Mesure de faible revenu - une personne', '$', 'int']]),
      tbl({ type: 'table', id: 'rrClasses', title: 'Repères de revenu - classes', path: 'reperesRevenu.classes', keyOf: function (r) { return r.id; },
        columns: [col('label', 'Classe', 'text', { width: 22, required: true }), col('min', 'Borne inférieure (% du revenu médian)', 'int', { width: 18 }), col('max', 'Borne supérieure (% du revenu médian)', 'int', { width: 18 }), col('desc', 'Description (texte affiché)', 'text', { width: 70 })],
        allowAdd: false, note: 'Une borne vide signifie « sans limite ». Les montants en dollars par taille de ménage sont calculés par la plateforme.' })
    ]);
    pushAll(sheetByName('MRC - Santé'), [
      tbl({ type: 'table', id: 'saLeviers', title: 'Leviers d\'action', path: 'sante.leviers', keyOf: ix('l'),
        columns: [col('name', 'Levier', 'text', { width: 40, required: true }), col('scope', 'Portée', 'text', { width: 22 }), col('desc', 'Description (texte affiché)', 'text', { width: 70 }), col('determinants', 'Déterminants liés', 'list', { width: 16 })],
        allowAdd: true, spare: 3, newItem: function () { return { name: '', emoji: '', scope: '', desc: '', determinants: [] }; }, note: LIST_NOTE + DET_NOTE }),
      tbl({ type: 'table', id: 'saLinks', title: 'Liens entre les piliers et la santé', path: 'sante.links', keyOf: ix('k'),
        columns: [col('from', 'Élément de départ', 'text', { width: 36, required: true }), col('pillar', 'Pilier d\'origine', 'text', { width: 28 }), col('to', 'Effet sur', 'text', { width: 30 }), col('det', 'Déterminant', 'text', { width: 12 }),
          col('strength', 'Force du lien', 'enum', { enum: ['Fort', 'Moyen', 'Faible'], width: 12 }), col('desc', 'Description (texte affiché)', 'text', { width: 70 })],
        allowAdd: true, spare: 3, newItem: function () { return { from: '', pillar: '', to: '', det: '', strength: 'Moyen', desc: '' }; }, note: 'Une ligne par lien.' + DET_NOTE })
    ]);
    pushAll(sheetByName('MRC - Logements'), [
      tbl({ type: 'table', id: 'lgRegions', title: 'Enfants en attente d\'une place - données publiées', path: 'logements.attente.regions', keyOf: ix('r'),
        columns: [col('label', 'Territoire', 'text', { width: 30, required: true }), col('valeur', 'Enfants en attente', 'int', { width: 16 }), col('date', 'Date de la donnée', 'text', { width: 18 }), col('real', 'Donnée réelle ?', 'bool', { width: 14 })],
        allowAdd: true, spare: 2, newItem: function () { return { label: '', valeur: null, date: '', real: true }; } }),
      tbl({ type: 'table', id: 'lgSignaux', title: 'Services de garde - chronologie des signaux', path: 'logements.attente.signaux', keyOf: ix('s'),
        columns: [col('texte', 'Signal (texte affiché)', 'text', { width: 80, required: true }), col('periode', 'Période', 'text', { width: 16 }), col('source', 'Source', 'text', { width: 40 })],
        allowAdd: true, spare: 3, newItem: function () { return { periode: '', texte: '', source: '' }; } })
    ]);
    pushAll(sheetByName('MRC - Climat'), [
      tbl({ type: 'table', id: 'clPortee', title: 'Portée de l\'aménagement - classes de leviers', path: 'climat.portee.classes', keyOf: function (r) { return r.cle; },
        columns: [col('label', 'Classe', 'text', { width: 34, required: true }), col('t', 'tCO₂éq', 'num', { decimals: 1, width: 12 }), col('pct', 'Part (%)', 'num', { decimals: 1, width: 10 }), col('leviers', 'Leviers (texte affiché)', 'text', { width: 90 })], allowAdd: false }),
      tbl({ type: 'table', id: 'clConstats', title: 'Constats du plan climat', path: 'climat.constats', keyOf: ix('c'),
        columns: [col('titre', 'Titre', 'text', { width: 44, required: true }), col('niveau', 'Étiquette', 'text', { width: 20 }), col('texte', 'Texte affiché', 'text', { width: 90 })],
        allowAdd: true, spare: 2, newItem: function () { return { niveau: '', titre: '', texte: '' }; } }),
      tbl({ type: 'table', id: 'clLimites', title: 'Limites de l\'inventaire', path: 'climat.limites', keyOf: ix('m'),
        columns: [col('titre', 'Titre', 'text', { width: 44, required: true }), col('niveau', 'Étiquette', 'text', { width: 20 }), col('texte', 'Texte affiché', 'text', { width: 90 })],
        allowAdd: true, spare: 2, newItem: function () { return { niveau: '', titre: '', texte: '' }; } }),
      strs('clSources', 'Sources clés de l\'inventaire', 'climat.sourcesCles', 'Source')
    ]);

    /* ── MRC - Collaborations ── */
    if (isArr('collaborations')) sheets.push({
      name: 'MRC - Collaborations', kind: 'mrc', intro: 'Collaborations et maillages entre entreprises et municipalités.',
      blocks: [{ type: 'table', id: 'collabs', title: 'Collaborations', path: 'collaborations', keyOf: function (c) { return c.id; },
        columns: [col('name', 'Collaboration', 'text', { width: 44, required: true }), col('type', 'Type', 'enum', { enum: ['confirmee', 'possible', 'innovante'], width: 12 }), col('inference_score', 'Score (0 à 100)', 'int', { width: 10, min: 0, max: 100 }),
          col('companies', 'Entreprises', 'list', { width: 34 }), col('municipalities', 'Municipalités', 'list', { width: 28 }), col('desc', 'Description (texte affiché)', 'text', { width: 60 }), col('impact', 'Retombées', 'text', { width: 40 }), col('status', 'État d\'avancement', 'text', { width: 34 })],
        allowAdd: true, spare: 3, note: LIST_NOTE + ' Type : confirmee, possible ou innovante.',
        newItem: function (D2) { var mx = 0; (D2.collaborations || []).forEach(function (c) { var m = /^col(\d+)$/.exec(c.id || ''); if (m) mx = Math.max(mx, +m[1]); }); colSeq++; return { id: 'col' + (mx + colSeq), name: '', type: 'possible', emoji: '', inference_score: 0, companies: [], municipalities: [], desc: '', impact: '', status: '' }; } }]
    });

    /* ── Textes d'analyse ── */
    var TX = [
      txts('Général', [['meta.note', 'Note de version', 'affichée dans « À propos »'], ['meta.validation', 'Mention de validation'], ['_sources', 'Sources générales de la plateforme']]),
      txts('Portrait industriel (LGP)', [['portraitLGP.perimetre', 'Périmètre'], ['portraitLGP.note', 'Note'], ['portraitLGP.distinctifsNote', 'Industries distinctives - note']]),
      txts('Main-d\'œuvre', [['mainOeuvre.dashboardLink', 'Lien vers le tableau de bord externe', 'adresse web complète']]),
      txts('Démographie', [['demographie.source', 'Source'], ['demographie.note', 'Note']]),
      txts('Logements et services de garde', [['logements.note', 'Note'], ['logements.sourcesPistes', 'Sources et pistes'], ['logements.statut', 'Statut des données'],
        ['logements.legende.real', 'Légende - donnée réelle'], ['logements.legende.est', 'Légende - estimation'], ['logements.legende.todo', 'Légende - à compléter'],
        ['logements.attente.constat', 'Enfants en attente - constat'], ['logements.attente.ratioNote', 'Enfants en attente - note sur le ratio'], ['logements.attente.source', 'Enfants en attente - source']]),
      txts('Repères de revenu', [['reperesRevenu.concept', 'Concept'], ['reperesRevenu.source', 'Source'], ['reperesRevenu.note', 'Note']]),
      txts('Pilier Santé', [['sante.compositeNote', 'Note de lecture'], ['sante.cadre.nom', 'Cadre de référence - nom'], ['sante.cadre.reference', 'Cadre de référence - référence']]),
      txts('Plan climat', [['climat.titre', 'Titre'], ['climat.portee.note', 'Portée de l\'aménagement - note'], ['climat.pont', 'Lien avec la santé et l\'aménagement']])
    ].filter(function (b) { return b; });
    if (TX.length) sheets.push({ name: 'Textes d\'analyse', kind: 'texte', valueWidth: 100, intro: 'Textes rédigés qui s\'affichent dans les sections de la plateforme. Les indicateurs chiffrés se trouvent dans les feuilles « MRC - … ».', blocks: TX });

    /* ── Constats MADA (data/mada/constats.json) ── */
    if (D._mada) {
      var MA = D._mada, mb = [];
      var typeKeys = Object.keys(MA.types || {}), dimIds = ((MA.acces && MA.acces.dimensions) || []).map(function (x) { return x.id; }), axeIds = (MA.axes || []).map(function (a) { return a.id; });
      mb.push(txts('Démarche', [['_mada.meta.titre', 'Titre'], ['_mada.meta.demarche', 'Démarche'], ['_mada.meta.source', 'Source'], ['_mada.meta.periode', 'Période de collecte'],
        ['_mada.meta.organismesRencontres', 'Organismes rencontrés', null, 'int'], ['_mada.meta.organismesPrevus', 'Organismes prévus', null, 'int'],
        ['_mada.meta.integration', 'Date d\'intégration', 'AAAA-MM-JJ - mise à jour automatiquement si un constat change'], ['_mada.meta.lecture', 'Clé de lecture'], ['_mada.meta.aCompleter', 'Éléments à compléter'],
        ['_mada.meta.lectureSante', 'Clé de lecture - pilier Santé'], ['_mada.meta.sansConstat', 'Mention affichée en l\'absence de constat']]));
      mb.push(strs('madaOrg', 'Organismes rencontrés', '_mada.meta.organismes', 'Organisme', { width: 60 }));
      mb.push(txts('Libellés des types de constats', typeKeys.map(function (k) { return ['_mada.types.' + k, 'Type « ' + k + ' »']; })));
      mb.push(tbl({ type: 'table', id: 'madaAxes', title: 'Axes de la consultation', path: '_mada.axes', keyOf: function (a) { return a.id; },
        columns: [col('nom', 'Axe', 'text', { width: 34, required: true }), col('organismes', 'Organismes qui l\'ont abordé', 'int', { width: 16 }), col('det', 'Déterminant de la santé lié', 'text', { width: 16 })], allowAdd: false, note: 'Les constats de chaque axe se saisissent dans les tableaux qui suivent.' + DET_NOTE }));
      (MA.axes || []).forEach(function (a) {
        mb.push(tbl({ type: 'table', id: 'madaC@' + a.id, title: 'Constats - ' + a.nom, path: '_mada.axes[id=' + a.id + '].constats', keyOf: ix('c'),
          columns: [col('texte', 'Constat (texte affiché)', 'text', { width: 90, required: true }), col('t', 'Type', 'enum', { enum: typeKeys, width: 12 }), col('n', 'Organismes', 'int', { width: 11 }), col('acces', 'Dimension de l\'accès', 'enum', { enum: dimIds, width: 14 })],
          allowAdd: true, spare: 3, newItem: function () { return { t: typeKeys[0] || 'enjeu', n: 1, texte: '' }; } }));
      });
      mb.push(txts('Chiffres donnés par les organismes', [['_mada.chiffres.note', 'Note']]));
      mb.push(tbl({ type: 'table', id: 'madaChiffres', title: 'Chiffres donnés par les organismes - liste', path: '_mada.chiffres.items', keyOf: ix('x'),
        columns: [col('libelle', 'Mesure décrite', 'text', { width: 80, required: true }), col('valeur', 'Valeur affichée', 'text', { width: 18 }), col('axe', 'Axe', 'enum', { enum: axeIds, width: 16 })],
        allowAdd: true, spare: 3, newItem: function () { return { valeur: '', libelle: '', axe: axeIds[0] || '' }; } }));
      mb.push(txts('Dimensions de l\'accès', [['_mada.acces.titre', 'Titre'], ['_mada.acces.note', 'Note']]));
      mb.push(tbl({ type: 'table', id: 'madaDims', title: 'Dimensions de l\'accès - définitions', path: '_mada.acces.dimensions', keyOf: function (x) { return x.id; },
        columns: [col('nom', 'Dimension', 'text', { width: 30, required: true }), col('desc', 'Définition', 'text', { width: 90 })], allowAdd: false }));
      Object.keys(MA.notesVues || {}).forEach(function (k) {
        mb.push(txts('Note terrain - ' + k, [['_mada.notesVues.' + k + '.titre', 'Titre']]));
        mb.push(strs('madaNote@' + k, 'Note terrain - ' + k + ' - points', '_mada.notesVues.' + k + '.points', 'Point (texte affiché)'));
      });
      sheets.push({ name: 'Milieu - Constats MADA', kind: 'extra', root: '_mada', valueWidth: 90, intro: 'Constats de la consultation MADA auprès des organismes (vues « Constats du milieu », Logements et pilier Santé).', blocks: mb.filter(function (b) { return b; }) });
    }

    /* ── Territoire apprenant (data/sante/apprenant.json) ── */
    if (D._apprenant) {
      var AP = D._apprenant, ab = [], eb = [];
      var srcIds = Object.keys(AP.sources || {});
      var SRC_NOTE = srcIds.length ? ' Sources permises : ' + srcIds.join(', ') + ' (tableau « Sources » de la feuille « Santé - Apprenant »).' : '';
      ab.push(txts('Cadre général', [['_apprenant.meta.maj', 'Date de mise à jour', 'AAAA-MM-JJ - mise à jour automatiquement si un contenu change'], ['_apprenant.meta.cadre', 'Cadre'], ['_apprenant.meta.limite', 'Limite'], ['_apprenant.voixCitoyenne', 'Voix citoyenne'],
        ['_apprenant.journal.note', 'Journal - note'], ['_apprenant.instances.note', 'Instances - note'], ['_apprenant.instances.src', 'Instances - source'], ['_apprenant.ancrage.titre', 'Ancrage - titre'], ['_apprenant.ancrage.note', 'Ancrage - note'],
        ['_apprenant.donnees.note', 'Gouvernance des données - note'], ['_apprenant.principes.titre', 'Principes - titre'], ['_apprenant.principes.src', 'Principes - source']]));
      ab.push(tbl({ type: 'table', id: 'apSources', title: 'Sources', path: '_apprenant.sources', custom: 'dict', prefix: 'src',
        columns: [col('_k', 'Identifiant', 'text', { width: 44, locked: true }), col('l', 'Libellé affiché', 'text', { width: 90, required: true }), col('u', 'Adresse web (facultatif)', 'text', { width: 40 })],
        allowAdd: true, spare: 4, note: 'L\'identifiant sert à citer la source dans les autres tableaux (colonne « Source »). Pour une nouvelle source, choisissez un identifiant court sans espace ni accent; laissé vide, il est attribué automatiquement.' }));
      ab.push(tbl({ type: 'table', id: 'apJournal', title: 'Journal des décisions', path: '_apprenant.journal.entrees', keyOf: ix('j'),
        columns: [col('sujet', 'Sujet', 'text', { width: 44, required: true }), col('date', 'Date', 'text', { width: 90 }), col('avant', 'Avant', 'text', { width: 40 }), col('apres', 'Après', 'text', { width: 60 }), col('declencheur', 'Déclencheur', 'text', { width: 50 })],
        allowAdd: true, spare: 5, newItem: function () { return { date: '', sujet: '', avant: '', apres: '', declencheur: '' }; }, note: 'Une ligne par décision. Date au format AAAA-MM-JJ.' }));
      ab.push(tbl({ type: 'table', id: 'apEtapes', title: 'Étapes de la boucle', path: '_apprenant.etapes', keyOf: function (x) { return x.id; },
        columns: [col('nom', 'Étape', 'text', { width: 44, required: true }), col('desc', 'Description', 'text', { width: 90 })], allowAdd: false }));
      ab.push(strs('apStatuts', 'Statuts des participants', '_apprenant.statuts', 'Statut', { width: 44 }));
      ab.push(tbl({ type: 'table', id: 'apInstances', title: 'Instances', path: '_apprenant.instances.liste', keyOf: ix('i'),
        columns: [col('nom', 'Instance', 'text', { width: 44, required: true }), col('mandat', 'Mandat', 'text', { width: 90 }), col('statuts', 'Statuts représentés', 'list', { width: 40 })],
        allowAdd: true, spare: 3, newItem: function () { return { nom: '', mandat: '', statuts: [] }; }, note: LIST_NOTE + ' Les statuts doivent reprendre ceux du tableau « Statuts des participants ».' }));
      ab.push(tbl({ type: 'table', id: 'apAncrage', title: 'Ancrage territorial', path: '_apprenant.ancrage.items', keyOf: ix('a'),
        columns: [col('texte', 'Texte affiché', 'text', { width: 44, required: true }), col('src', 'Source (texte)', 'text', { width: 90 }), col('prov', 'Provenance', 'enum', { enum: PROV, width: 14 })],
        allowAdd: true, spare: 2, newItem: function () { return { prov: 'reel', texte: '', src: '' }; }, note: 'Provenance : reel (donnée publiée), terrain (constat du milieu) ou todo (à documenter).' }));
      ab.push(tbl({ type: 'table', id: 'apJeux', title: 'Gouvernance des données - jeux de données', path: '_apprenant.donnees.jeux', keyOf: ix('g'),
        columns: [col('nom', 'Jeu de données', 'text', { width: 44, required: true }), col('fournisseur', 'Fournisseur', 'text', { width: 90 }), col('mode', 'Arrivée sur la plateforme', 'text', { width: 28 }), col('frequence', 'Fréquence', 'text', { width: 28 }),
          col('conditions', 'Conditions de réutilisation', 'text', { width: 34 }), col('vues', 'Vues concernées', 'text', { width: 34 })],
        allowAdd: true, spare: 3, newItem: function () { return { nom: '', fournisseur: '', mode: '', frequence: '', conditions: '', vues: '' }; } }));
      ab.push(tbl({ type: 'table', id: 'apPrincipes', title: 'Principes d\'équité', path: '_apprenant.principes.liste', keyOf: ix('p'),
        columns: [col('nom', 'Principe', 'text', { width: 44, required: true }), col('texte', 'Texte affiché', 'text', { width: 90 }), col('ou', 'Où il s\'applique', 'text', { width: 40 }), col('no', 'Numéro', 'int', { width: 10 })],
        allowAdd: true, spare: 2, newItem: function () { return { no: null, nom: '', texte: '', ou: '' }; } }));
      ab.push(strs('apEquiteGen', 'Questions d\'équité génériques', '_apprenant.equiteGenerique', 'Question', { fixed: true }));
      ab.push(txts('Inégalités sociales de santé', [['_apprenant.iss.definition', 'Définition'], ['_apprenant.iss.manque', 'Données manquantes'], ['_apprenant.iss.jeunes.titre', 'Portrait des jeunes - titre'], ['_apprenant.iss.jeunes.note', 'Portrait des jeunes - note'],
        ['_apprenant.iss.jeunes.src', 'Portrait des jeunes - source'], ['_apprenant.iss.jeunes.verif', 'Portrait des jeunes - vérification']]));
      ab.push(tbl({ type: 'table', id: 'apMecan', title: 'Inégalités sociales de santé - mécanismes', path: '_apprenant.iss.mecanismes', keyOf: ix('m'),
        columns: [col('nom', 'Mécanisme', 'text', { width: 44, required: true }), col('texte', 'Texte affiché', 'text', { width: 90 })], allowAdd: true, spare: 2, newItem: function () { return { nom: '', texte: '' }; } }));
      ab.push(tbl({ type: 'table', id: 'apExemples', title: 'Inégalités sociales de santé - exemples', path: '_apprenant.iss.exemples', keyOf: ix('e'),
        columns: [col('titre', 'Titre', 'text', { width: 44, required: true }), col('texte', 'Texte affiché', 'text', { width: 90 })], allowAdd: true, spare: 2, newItem: function () { return { titre: '', texte: '' }; } }));
      var groupes = (AP.iss && AP.iss.jeunes && AP.iss.jeunes.groupes) || [];
      if (groupes.length) ab.push(tbl({ type: 'table', id: 'apGroupes', title: 'Portrait des jeunes - groupes d\'indicateurs', path: '_apprenant.iss.jeunes.groupes', keyOf: ix('g'),
        columns: [col('nom', 'Groupe', 'text', { width: 44, required: true }), col('det', 'Déterminants liés', 'list', { width: 90 })], allowAdd: false, note: LIST_NOTE + DET_NOTE }));
      groupes.forEach(function (g, gi) {
        ab.push(tbl({ type: 'table', id: 'apGrp@' + gi, title: 'Portrait des jeunes - ' + g.nom, path: '_apprenant.iss.jeunes.groupes[' + gi + '].items', keyOf: ix('n'),
          columns: [col('l', 'Indicateur', 'text', { width: 44, required: true }),
            col('v0', 'Valeur (%)', 'num', { decimals: 1, width: 90, get: function (it) { return (it.v || [])[0]; }, set: function (it, v) { if (!Array.isArray(it.v)) it.v = []; it.v[0] = v; } }),
            col('q', 'Écart avec le reste du Québec', 'text', { width: 28 }), col('cv', 'Précision', 'text', { width: 12 })],
          allowAdd: true, spare: 2, newItem: function () { return { l: '', v: [null], q: 'ns' }; }, note: 'Écart : + (plus élevé), - (plus faible) ou ns (non significatif). Précision : * ou ** si l\'estimation est imprécise, sinon vide.' }));
      });
      sheets.push({ name: 'Santé - Apprenant', kind: 'extra', root: '_apprenant', valueWidth: 90, intro: 'Territoire apprenant : sources, journal des décisions, instances, gouvernance des données, équité et portrait des jeunes.', blocks: ab.filter(function (b) { return b; }) });

      var etapes = (AP.etapes || []).filter(function (e) { return e && e.id; });
      eb.push(tbl({ type: 'table', id: 'apEnjeux', title: 'Enjeux suivis', path: '_apprenant.enjeux', keyOf: function (e) { return e.id; },
        columns: [col('nom', 'Enjeu', 'text', { width: 44, required: true }), col('resume', 'Résumé (texte affiché)', 'text', { width: 90 }), col('det', 'Déterminant lié', 'text', { width: 16 })],
        allowAdd: false, note: 'Chaque enjeu a ensuite un tableau par étape de la boucle (savoirs, délibération, décision, suivi, ajustement). L\'ajout d\'un nouvel enjeu se fait avec la scientifique en chef.' + DET_NOTE }));
      (AP.enjeux || []).forEach(function (e) {
        etapes.forEach(function (et) {
          if (!Array.isArray(e[et.id])) return;
          eb.push(tbl({ type: 'table', id: 'apE@' + e.id + '@' + et.id, title: e.nom + ' - ' + et.nom, path: '_apprenant.enjeux[id=' + e.id + '].' + et.id, keyOf: ix('t'),
            columns: [col('texte', 'Trace (texte affiché)', 'text', { width: 44, required: true }), col('date', 'Date', 'text', { width: 90 }), col('src', 'Source', 'text', { width: 16 }), col('prov', 'Provenance', 'enum', { enum: PROV, width: 14 })],
            allowAdd: true, spare: 2, newItem: function () { return { date: null, texte: '', src: null, prov: 'reel' }; }, note: 'Date : AAAA-MM-JJ, AAAA-MM ou une période en toutes lettres.' + SRC_NOTE }));
        });
        if (e.equite && typeof e.equite === 'object') {
          var ep = '_apprenant.enjeux[id=' + e.id + '].equite';
          eb.push(txts(e.nom + ' - lecture d\'équité', [[ep + '.objectif', 'Objectif'], [ep + '.note', 'Note'], [ep + '.src', 'Source']]));
          eb.push(tbl({ type: 'table', id: 'apEq@' + e.id, title: e.nom + ' - lecture d\'équité, questions', path: ep + '.blocs', keyOf: ix('b'),
            columns: [col('q', 'Question', 'text', { width: 44, required: true }), col('r', 'Réponses', 'list', { width: 90 })], allowAdd: false, note: LIST_NOTE }));
        }
      });
      sheets.push({ name: 'Santé - Enjeux', kind: 'extra', root: '_apprenant', valueWidth: 90, intro: 'De la donnée à la décision : pour chaque enjeu, les traces de chaque étape de la boucle.', blocks: eb.filter(function (b) { return b; }) });
    }

    /* ── Une feuille par municipalité ── */
    var bands = (D.demographie && D.demographie.bands) || [];
    var projYears = (D.demographie && D.demographie.projYears) || [2026, 2031, 2036, 2041];
    var trendYears = (D.demographie && D.demographie.trendYears) || YEAR_FIELD_DEMO;
    var convNames = ((am.conversion && am.conversion.byMuni) || []).map(function (x) { return x.name; });
    munis.forEach(function (mu) {
      var mp = 'municipalities[code=' + mu.code + ']';
      var blocks = [];
      blocks.push({ type: 'fields', title: 'Identité', items: [
        fld(mp + '.pop', 'Population', 'int', { note: 'habitants (décret MAMH) - la densité est recalculée automatiquement' }),
        fld(mp + '.surface', 'Superficie terrestre', 'num', { decimals: 1, note: 'km²' }),
        fld(mp + '.type', 'Statut', 'enum', { enum: MUNI_TYPES }), fld(mp + '.cat', 'Catégorie territoriale', 'enum', { enum: MUNI_CATS, note: 'urbain, rural ou rural_eloigne' }),
        fld(mp + '.role', 'Rôle (étiquette affichée)', 'text'), fld(mp + '.note', 'Note (texte affiché)', 'text')] });
      blocks.push({ type: 'table', id: 'demoPyr@' + mu.code, title: 'Démographie - structure par âge (estimation ISQ)', custom: 'demoPyr', code: mu.code,
        columns: [col('band', 'Groupe d\'âge', 'text', { width: 14, locked: true }), col('n', 'Personnes', 'int', { width: 12 })], allowAdd: false, note: 'Le portrait de la MRC (pyramide, totaux, projections) est la somme des 19 municipalités, recalculée automatiquement.' });
      blocks.push({ type: 'fields', title: 'Démographie - totaux', items: [fld(mp + '.demo.agg.a017', '0-17 ans', 'int'), fld(mp + '.demo.agg.a1864', '18-64 ans', 'int'), fld(mp + '.demo.agg.a65', '65 ans et plus', 'int'), fld(mp + '.demo.agg.tot', 'Total (estimation ISQ)', 'int'),
        fld(mp + '.demo.agemoy.2026', 'Âge moyen 2026', 'num', { decimals: 2 }), fld(mp + '.demo.agemoy.2041', 'Âge moyen projeté 2041', 'num', { decimals: 2 })] });
      blocks.push({ type: 'table', id: 'demoTrend@' + mu.code, title: 'Démographie - évolution de la population', custom: 'demoTrend', code: mu.code,
        columns: [col('year', 'Année', 'text', { width: 10, locked: true }), col('pop', 'Population', 'int', { width: 12 })], allowAdd: false });
      blocks.push({ type: 'table', id: 'demoProj@' + mu.code, title: 'Démographie - projections', custom: 'demoProj', code: mu.code,
        columns: [col('year', 'Année', 'text', { width: 10, locked: true }), col('tot', 'Total', 'int', { width: 10 }), col('a019', '0-19 ans', 'int', { width: 10 }), col('a2064', '20-64 ans', 'int', { width: 10 }), col('a65', '65 ans et plus', 'int', { width: 12 })], allowAdd: false });
      var lp = 'logements.parMuni[code=' + mu.code + ']';
      blocks.push({ type: 'fields', title: 'Logements et services de garde', items: [
        fld(lp + '.logements.total', 'Logements - parc total', 'int'), fld(lp + '.logements.locatifs', 'Logements locatifs', 'int'), fld(lp + '.logements.sociaux', 'Logements sociaux', 'int', { note: 'vide = non renseigné' }), fld(lp + '.logements.coop', 'Logements coopératifs', 'int', { note: 'vide = non renseigné' }),
        fld(lp + '.logements.real', 'Logements - donnée réelle ?', 'bool'), fld(lp + '.logements.est', 'Logements - estimation ?', 'bool'), fld(lp + '.logements.source', 'Logements - source (texte affiché)', 'text'),
        fld(lp + '.garderies.cpe', 'CPE (installations)', 'int', { note: 'vide = non renseigné' }), fld(lp + '.garderies.garderies', 'Garderies', 'int'), fld(lp + '.garderies.milieuFamilial', 'Places en milieu familial', 'int'), fld(lp + '.garderies.placesTotal', 'Places - total', 'int'),
        fld(lp + '.garderies.real', 'Garderies - donnée réelle ?', 'bool'), fld(lp + '.garderies.source', 'Garderies - source (texte affiché)', 'text')],
        note: 'Parc de logements, logements locatifs, CPE, garderies et places en installation sont extraits automatiquement de sources officielles (Statistique Canada, ministère de la Famille). À l\'affichage, ces extractions remplacent la valeur saisie ici.' });
      var kp = 'climat.parMuni[muni=' + mu.name + ']';
      blocks.push({ type: 'fields', title: 'Plan climat - émissions de GES (tCO₂éq) et activités', items: [
        fld(kp + '.pop', 'Population de référence (inventaire)', 'int'), fld(kp + '.pop36', 'Population projetée 2036', 'int'),
        fld(kp + '.res', 'Émissions - résidentiel', 'num', { decimals: 1 }), fld(kp + '.ci', 'Émissions - commercial et institutionnel', 'num', { decimals: 1 }), fld(kp + '.ind', 'Émissions - industriel', 'num', { decimals: 1 }),
        fld(kp + '.agri', 'Émissions - agriculture', 'num', { decimals: 1 }), fld(kp + '.transp', 'Émissions - transport', 'num', { decimals: 1 }), fld(kp + '.mr', 'Émissions - matières résiduelles', 'num', { decimals: 1 }),
        fld(kp + '.supRes', 'Surface résidentielle', 'num', { decimals: 1, note: 'm²' }), fld(kp + '.supCi', 'Surface commerciale et institutionnelle', 'num', { decimals: 1, note: 'm²' }), fld(kp + '.supInd', 'Surface industrielle', 'num', { decimals: 1, note: 'm²' }), fld(kp + '.supAgri', 'Surface agricole', 'num', { decimals: 1, note: 'm²' }),
        fld(kp + '.cheptel', 'Cheptel (têtes)', 'int'), fld(kp + '.haCult', 'Hectares cultivés', 'num', { decimals: 1 })],
        note: 'Total, périmètre ATCL, émissions par habitant, part de la MRC et secteur dominant sont recalculés automatiquement.' });
      if (convNames.indexOf(mu.name) >= 0) {
        var cp = 'amenagement.conversion.byMuni[name=' + mu.name + ']';
        blocks.push({ type: 'fields', title: 'Aménagement - conversion résidence / villégiature', items: [fld(cp + '.villegiature', 'Villégiature', 'enum', { enum: ['Élevée', 'Moyenne', 'Faible'] }), fld(cp + '.net', 'Tendance nette', 'text'), fld(cp + '.note', 'Note', 'text')] });
      }
      blocks.push({ type: 'table', id: 'companies@' + mu.code, title: 'Entreprises et employeurs', custom: 'companies', code: mu.code, muni: mu.name,
        columns: [col('name', 'Entreprise', 'text', { width: 40, required: true }), col('sector', 'Secteur', 'enum', { enum: sectorNames(D), width: 30 }), col('jobs', 'Emplois', 'int', { width: 9, blankAs: 0 }),
          col('status', 'Statut', 'enum', { enum: CO_STATUS, width: 13 }), col('desc', 'Description (texte affiché)', 'text', { width: 70 })],
        allowAdd: true, spare: 8, note: 'Une ligne par entreprise. Pour ajouter une entreprise, utilisez une ligne libre; pour la retirer, effacez son nom. Statut « a_completer » = effectif non confirmé, exclu des totaux. Les membres touristiques sont saisis dans le tableau suivant.' });
      blocks.push({ type: 'table', id: 'membres@' + mu.code, title: 'Membres de Tourisme Région de Mégantic', custom: 'membres', code: mu.code, muni: mu.name,
        columns: memberCols, allowAdd: true, spare: 6, note: 'Une ligne par membre. Les comptes par municipalité, par catégorie et les fiches « tourisme » de la liste d\'entreprises sont régénérés automatiquement.' });
      sheets.push({ name: safeSheetName(mu.name), kind: 'muni', code: mu.code, muni: mu.name, intro: 'Feuille de la municipalité de ' + mu.name + ' (code géographique ' + mu.code + ').', blocks: blocks });
    });
    return sheets;
  }

  /* ─── accès aux lignes des tableaux (lecture des données actuelles) ─── */
  function tableRows(D, blk) {
    var rows;
    switch (blk.custom) {
      case 'trends': {
        var t = D.trends || { years: [] };
        rows = (t.years || []).map(function (y, i) {
          var r = { year: String(y), totalJobs: (t.totalJobs || [])[i], newBiz: (t.newBiz || [])[i], permitsMk: (t.permitsMk || [])[i] };
          Object.keys(t.bySector || {}).forEach(function (k) { r['sec:' + k] = t.bySector[k][i]; });
          return r;
        });
        return rows.map(function (r) { return { key: r.year, item: r }; });
      }
      case 'amPermits': { var p = (D.amenagement && D.amenagement.permits) || { years: [] }; return (p.years || []).map(function (y, i) { return { key: String(y), item: { year: String(y), totalMk: (p.totalMk || [])[i] } }; }); }
      case 'amConv': { var c = (D.amenagement && D.amenagement.conversion) || { years: [] }; return (c.years || []).map(function (y, i) { return { key: String(y), item: { year: String(y), chaletToResidence: (c.chaletToResidence || [])[i], residenceToChalet: (c.residenceToChalet || [])[i] } }; }); }
      case 'tourHors': return ((D.tourisme && D.tourisme.membres) || []).filter(function (m) { return m.horsMRC; }).map(function (m) { return { key: m.nom, item: m }; });
      case 'demoPyr': { var m1 = getPath(D, 'municipalities[code=' + blk.code + ']'); var pyr = (m1 && m1.demo && m1.demo.pyr) || []; var bands = (D.demographie && D.demographie.bands) || []; return bands.map(function (b, i) { return { key: b, item: { band: b, n: pyr[i] } }; }); }
      case 'demoTrend': { var m2 = getPath(D, 'municipalities[code=' + blk.code + ']'); var tr = (m2 && m2.demo && m2.demo.trend) || {}; var ty = (D.demographie && D.demographie.trendYears) || Object.keys(tr); return ty.map(function (y) { return { key: String(y), item: { year: String(y), pop: tr[String(y)] } }; }); }
      case 'demoProj': { var m3 = getPath(D, 'municipalities[code=' + blk.code + ']'); var pj = (m3 && m3.demo && m3.demo.proj) || {}; var py = (D.demographie && D.demographie.projYears) || Object.keys(pj); return py.map(function (y) { var o = pj[String(y)] || {}; return { key: String(y), item: { year: String(y), tot: o.tot, a019: o.a019, a2064: o.a2064, a65: o.a65 } }; }); }
      case 'companies': return (D.companies || []).filter(function (c) { return c.muni === blk.muni && c.src !== 'tourisme'; }).map(function (c) { return { key: c.id, item: c }; });
      case 'membres': return ((D.tourisme && D.tourisme.membres) || []).filter(function (m) { return m.muni === blk.muni && !m.horsMRC; }).map(function (m) { return { key: m.nom, item: m }; });
      case 'dict': { var o = getPath(D, blk.path) || {}; return Object.keys(o).map(function (k) { var it = { _k: k }; Object.keys(o[k] || {}).forEach(function (x) { it[x] = o[k][x]; }); return { key: k, item: it }; }); }
      default: { var arr = getPath(D, blk.path) || []; return arr.map(function (it, i) { return { key: String(blk.keyOf(it, i)), item: blk.scalar ? { v: it } : it }; }); }
    }
  }

  /* ─── valeurs de cellule ─── */
  function toCell(v, kind) {
    if (v === null || v === undefined) return null;
    if (kind === 'bool') return v ? 'Oui' : 'Non';
    if (kind === 'int' || kind === 'num') { var n = Number(v); return isNaN(n) ? null : n; }
    if (kind === 'list') return Array.isArray(v) ? v.join('\n') : String(v);
    return String(v);
  }
  function fromCell(raw, def, ctx) {
    // renvoie {ok, value, error}
    var kind = def.kind;
    if (raw && typeof raw === 'object' && raw.richText) raw = raw.richText.map(function (r) { return r.text; }).join('');
    if (raw instanceof Date) raw = raw.toISOString().slice(0, 10);
    if (kind === 'list') { if (isBlank(raw)) return { ok: true, value: [] }; return { ok: true, value: String(raw).split(/\r?\n|\s\|\s/).map(function (x) { return x.trim(); }).filter(function (x) { return x !== ''; }) }; }
    if (isBlank(raw)) {
      if (def.blankAs !== undefined) return { ok: true, value: def.blankAs };
      if (kind === 'text') return { ok: true, value: '' };
      return { ok: true, value: null };
    }
    if (kind === 'int' || kind === 'num') {
      var n = typeof raw === 'number' ? raw : Number(String(raw).replace(/\s| /g, '').replace(',', '.').replace(/[$%]/g, ''));
      if (isNaN(n)) return { ok: false, error: 'valeur numérique attendue, reçu « ' + raw + ' »' };
      if (def.min !== undefined && n < def.min) return { ok: false, error: 'valeur inférieure au minimum ' + def.min };
      if (def.max !== undefined && n > def.max) return { ok: false, error: 'valeur supérieure au maximum ' + def.max };
      return { ok: true, value: kind === 'int' ? Math.round(n) : round(n, def.decimals !== undefined ? def.decimals : 2) };
    }
    if (kind === 'bool') { var s = String(raw).trim().toLowerCase(); if (['oui', 'o', 'yes', 'true', '1', 'vrai'].indexOf(s) >= 0) return { ok: true, value: true }; if (['non', 'n', 'no', 'false', '0', 'faux'].indexOf(s) >= 0) return { ok: true, value: false }; return { ok: false, error: 'Oui ou Non attendu, reçu « ' + raw + ' »' }; }
    if (kind === 'enum') { var sv = normText(raw); if (def.enum && def.enum.indexOf(sv) < 0) return { ok: false, error: 'valeur « ' + sv + ' » non permise (choix : ' + def.enum.join(', ') + ')' }; return { ok: true, value: sv }; }
    return { ok: true, value: typeof raw === 'number' ? String(raw) : normText(raw) };
  }
  /* Colonne à accès particulier (ex. première valeur d'un tableau) : get / set facultatifs. */
  function cget(item, c) { return c.get ? c.get(item) : item[c.key]; }
  function cset(item, c, v) { if (c.set) c.set(item, v); else item[c.key] = v; }
  function same(a, b, kind) {
    if (kind === 'int' || kind === 'num') { if (a == null && b == null) return true; if (a == null || b == null) return false; return Math.abs(Number(a) - Number(b)) < 1e-9; }
    if (kind === 'bool') return !!a === !!b;
    if (kind === 'list') return (Array.isArray(a) ? a : []).map(normText).join('\n') === (Array.isArray(b) ? b : []).map(normText).join('\n');
    return normText(a) === normText(b);
  }

  /* ═════════════ GÉNÉRATION (ExcelJS) ═════════════ */
  var ST = {
    title: { font: { name: 'Calibri', size: 16, bold: true, color: { argb: 'FF0B3D2E' } } },
    sub: { font: { name: 'Calibri', size: 10, italic: true, color: { argb: 'FF555555' } } },
    block: { font: { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } }, fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1A4D2E' } } },
    head: { font: { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF0B3D2E' } }, fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE3EFE8' } } },
    label: { font: { name: 'Calibri', size: 10, color: { argb: 'FF1C2533' } } },
    note: { font: { name: 'Calibri', size: 9, italic: true, color: { argb: 'FF6B7280' } } },
    input: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFF8DC' } }, font: { name: 'Calibri', size: 10, color: { argb: 'FF111827' } } },
    spare: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFFDF0' } }, font: { name: 'Calibri', size: 10, color: { argb: 'FF111827' } } },
    lockedCell: { fill: { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3F4F6' } }, font: { name: 'Calibri', size: 10, color: { argb: 'FF374151' } } }
  };
  var THIN = { style: 'thin', color: { argb: 'FFD1D5DB' } };
  function border(c) { c.border = { top: THIN, left: THIN, bottom: THIN, right: THIN }; }
  function applyStyle(c, st) { if (st.font) c.font = st.font; if (st.fill) c.fill = st.fill; }

  function numFmt(def) { if (def.kind === 'int') return '#,##0'; if (def.kind === 'num') { var d = def.decimals !== undefined ? def.decimals : 2; return d ? '#,##0.' + new Array(d + 1).join('0') : '#,##0'; } return '@'; }
  function validation(def) {
    var errT = 'Valeur non conforme';
    if (def.kind === 'int') return { type: 'whole', operator: 'between', allowBlank: true, formulae: [def.min !== undefined ? def.min : -1000000000, def.max !== undefined ? def.max : 1000000000000], showErrorMessage: true, errorStyle: 'stop', errorTitle: errT, error: 'Entrez un nombre entier' + (def.min !== undefined ? ' (min ' + def.min + ')' : '') + '.' };
    if (def.kind === 'num') return { type: 'decimal', operator: 'between', allowBlank: true, formulae: [-1e12, 1e12], showErrorMessage: true, errorStyle: 'stop', errorTitle: errT, error: 'Entrez un nombre (décimales avec la virgule ou le point selon vos paramètres Excel).' };
    if (def.kind === 'bool') return { type: 'list', allowBlank: true, formulae: ['"Oui,Non"'], showErrorMessage: true, errorStyle: 'stop', errorTitle: errT, error: 'Choisissez Oui ou Non.' };
    if (def.kind === 'enum' && def.enum && def.enum.length) {
      var joined = def.enum.join(',');
      if (joined.length < 250 && def.enum.every(function (e) { return e.indexOf(',') < 0 && e.indexOf('"') < 0; })) return { type: 'list', allowBlank: true, formulae: ['"' + joined + '"'], showErrorMessage: true, errorStyle: 'stop', errorTitle: errT, error: 'Choisissez une valeur dans la liste déroulante.' };
      return { listRef: true };
    }
    return null;
  }

  function buildWorkbook(ExcelJS, D, options) {
    options = options || {};
    var wb = new ExcelJS.Workbook();
    wb.creator = 'MRC du Granit - Tableau de bord territorial';
    wb.created = new Date();
    if (options.extras) D = compose(D, options.extras);
    var spec = buildSpec(D);
    var sheetPw = options.sheetPassword || options.password || '';
    var listsWs = null, listsCol = 0, protections = [];
    function enumRange(values) {
      if (!listsWs) { listsWs = wb.addWorksheet('_listes', { state: 'veryHidden' }); }
      listsCol++;
      var colLetter = colName(listsCol);
      values.forEach(function (v, i) { listsWs.getCell(colLetter + (i + 1)).value = v; });
      return "'_listes'!$" + colLetter + '$1:$' + colLetter + '$' + values.length;
    }

    /* Feuille Lisez-moi */
    var rm = wb.addWorksheet('Lisez-moi', { properties: { tabColor: { argb: 'FF1A4D2E' } } });
    rm.getColumn(1).width = 110;
    var lines = [
      ['Tableau de bord territorial - MRC du Granit', ST.title],
      ['Chiffrier de mise à jour · généré le ' + new Date().toLocaleDateString('fr-CA') + ' · période actuelle : ' + ((D.meta && D.meta.quarter) || '—') + ' · format v' + VERSION, ST.sub],
      [''],
      ['Comment procéder', ST.block],
      ['1. Sur le tableau de bord, cliquez « Mettre à jour les données », puis « Télécharger le chiffrier à jour ». Partez toujours d\'un chiffrier fraîchement téléchargé : il contient les données publiées à ce moment.', ST.label],
      ['2. Modifiez uniquement les cellules jaunes. Les autres cellules sont verrouillées : elles portent les libellés et la structure dont la plateforme a besoin.', ST.label],
      ['3. Tableaux : une ligne par élément. Pour ajouter un élément, remplissez une ligne libre (jaune pâle) au bas du tableau. Pour retirer un élément, effacez son nom ou son texte principal.', ST.label],
      ['4. Listes déroulantes : certaines cellules n\'acceptent que des valeurs précises (Oui / Non, statut, secteur…). Respectez-les, sinon la plateforme signalera une erreur.', ST.label],
      ['5. Cellules à plusieurs éléments (entreprises d\'une collaboration, déterminants liés, etc.) : un élément par ligne dans la cellule. Alt+Entrée ajoute une ligne.', ST.label],
      ['6. Enregistrez (Ctrl+S), puis glissez le fichier n\'importe où sur la page du tableau de bord. Vérifiez le résumé des changements, puis cliquez « Appliquer et publier ».', ST.label],
      [''],
      ['Où se trouve quoi (onglets au bas de l\'écran)', ST.block],
      ['• Onglets « MRC - … » (bleu) : données du territoire par thème, collaborations, leviers et liens du pilier Santé, plan climat.', ST.label],
      ['• Onglet « Textes d\'analyse » (gris) : introductions, notes, sources et constats rédigés qui s\'affichent dans chaque section.', ST.label],
      ['• Onglets « Milieu - … » et « Santé - … » (violet) : constats de la consultation MADA, territoire apprenant, enjeux et journal des décisions.', ST.label],
      ['• Un onglet par municipalité (orange) : population, démographie, logements, services de garde, plan climat, entreprises, membres touristiques.', ST.label],
      [''],
      ['Calculs automatiques de la plateforme', ST.block],
      ['• Densité de population de chaque municipalité (population ÷ superficie).', ST.label],
      ['• Portrait démographique de la MRC : pyramide des âges, totaux, évolution et projections = somme des 19 municipalités.', ST.label],
      ['• Tourisme : nombre de membres par municipalité, par grande section et par catégorie, hébergement (chambres, emplacements, chalets), et fiches « tourisme » de la liste d\'entreprises.', ST.label],
      ['• Logements : parc total de la MRC = somme des municipalités.', ST.label],
      ['• Plan climat : totaux par secteur, par habitant, périmètre ATCL, parts de chaque municipalité et secteur dominant.', ST.label],
      [''],
      ['Hors de portée de ce chiffrier', ST.block],
      ['Les données extraites automatiquement de sources officielles (Registraire des entreprises, services de garde, recensement, carte) se mettent à jour seules et priment à l\'affichage. La structure des pages et les graphiques relèvent du code de la plateforme.', ST.label],
      [''],
      ['Mise en forme des textes : quelques balises simples sont acceptées dans les textes (<b>gras</b>, <i>italique</i>, <br> pour un saut de ligne). Tout autre code est retiré à l\'importation.', ST.note],
      ['Colonne A et lignes grises : marqueurs techniques utilisés par la plateforme pour reconnaître chaque champ. Ne pas supprimer ni déplacer.', ST.note]
    ];
    rm.getColumn(2).hidden = true; rm.getCell(1, 2).value = 'EMPREINTE|' + fingerprint(D, spec) + '|' + new Date().toISOString();
    lines.forEach(function (l, i) { var c = rm.getCell(i + 1, 1); c.value = l[0]; if (l[1]) applyStyle(c, l[1]); c.alignment = { wrapText: true, vertical: 'top' }; if (l[1] === ST.block) { rm.getRow(i + 1).height = 20; } });
    protections.push(rm.protect(sheetPw, { selectLockedCells: true, selectUnlockedCells: true, spinCount: 2000 }));

    spec.forEach(function (sh) {
      var ws = wb.addWorksheet(sh.name, { properties: { tabColor: { argb: sh.kind === 'muni' ? 'FFD97706' : (sh.kind === 'texte' ? 'FF6B7280' : (sh.kind === 'extra' ? 'FF7C3AED' : 'FF1D7A8A')) } }, views: [{ state: 'frozen', ySplit: 2 }] });
      ws.getColumn(1).width = 2; ws.getColumn(1).hidden = true;
      var cw = sh.valueWidth || 24;
      ws.getColumn(2).width = 44; ws.getColumn(3).width = cw; ws.getColumn(4).width = sh.valueWidth ? 40 : 60;
      var r = 1;
      ws.getCell(r, 2).value = sh.name + (sh.kind === 'muni' ? ' - feuille municipale' : ''); applyStyle(ws.getCell(r, 2), ST.title); r++;
      ws.getCell(r, 2).value = sh.intro + ' Cellules jaunes = modifiables.'; applyStyle(ws.getCell(r, 2), ST.sub); ws.getCell(r, 2).alignment = { wrapText: false }; r += 2;
      var maxCols = 4;
      sh.blocks.forEach(function (blk) {
        if (blk.type === 'fields') {
          ws.getCell(r, 1).value = 'B|' + blk.title;
          ws.getCell(r, 2).value = blk.title; applyStyle(ws.getCell(r, 2), ST.block); applyStyle(ws.getCell(r, 3), ST.block); applyStyle(ws.getCell(r, 4), ST.block); r++;
          if (blk.note) { ws.getCell(r, 2).value = blk.note; applyStyle(ws.getCell(r, 2), ST.note); ws.mergeCells(r, 2, r, 4); ws.getCell(r, 2).alignment = { wrapText: true }; ws.getRow(r).height = 26; r++; }
          blk.items.forEach(function (it) {
            ws.getCell(r, 1).value = 'F|' + it.path;
            var lc = ws.getCell(r, 2); lc.value = it.label; applyStyle(lc, ST.label); border(lc);
            var vc = ws.getCell(r, 3); var v = getPath(D, it.path); vc.value = toCell(v, it.kind); applyStyle(vc, ST.input); border(vc); vc.protection = { locked: false };
            vc.numFmt = numFmt(it); if (it.kind === 'text') { vc.alignment = { wrapText: true, vertical: 'top' }; }
            var val = validation(it); if (val && val.listRef) val = { type: 'list', allowBlank: true, formulae: [enumRange(it.enum)], showErrorMessage: true, errorStyle: 'stop', errorTitle: 'Valeur non conforme', error: 'Choisissez une valeur dans la liste déroulante.' };
            if (val) vc.dataValidation = val;
            var nc = ws.getCell(r, 4); nc.value = it.note || ''; applyStyle(nc, ST.note); border(nc);
            if (it.kind === 'text' && v && String(v).length > cw - 2) { ws.getRow(r).height = Math.min(sh.valueWidth ? 330 : 170, 14 * Math.ceil(String(v).length / (cw * 1.08)) + 2); vc.alignment = { wrapText: true, vertical: 'top' }; }
            if (sh.valueWidth) { lc.alignment = { wrapText: true, vertical: 'top' }; nc.alignment = { wrapText: true, vertical: 'top' }; }
            r++;
          });
          r++;
        } else if (blk.type === 'table') {
          var cols = blk.columns; maxCols = Math.max(maxCols, cols.length + 1);
          ws.getCell(r, 1).value = 'T|' + blk.id;
          ws.getCell(r, 2).value = blk.title; for (var ci = 0; ci < cols.length; ci++) applyStyle(ws.getCell(r, 2 + ci), ST.block); r++;
          if (blk.note) { ws.getCell(r, 2).value = blk.note; applyStyle(ws.getCell(r, 2), ST.note); ws.mergeCells(r, 2, r, Math.max(4, cols.length + 1)); ws.getCell(r, 2).alignment = { wrapText: true, vertical: 'top' }; ws.getRow(r).height = 30; r++; }
          ws.getCell(r, 1).value = 'K|'; cols.forEach(function (c, i) { var kc = ws.getCell(r, 2 + i); kc.value = c.key; applyStyle(kc, ST.note); }); ws.getRow(r).hidden = true; r++;
          ws.getCell(r, 1).value = 'H|'; cols.forEach(function (c, i) { var hc = ws.getCell(r, 2 + i); hc.value = c.label; applyStyle(hc, ST.head); border(hc); hc.alignment = { wrapText: true, vertical: 'center' }; }); ws.getRow(r).height = 30; r++;
          var rows = tableRows(D, blk);
          var validations = cols.map(function (c) { var v = validation(c); if (v && v.listRef) v = { type: 'list', allowBlank: true, formulae: [enumRange(c.enum)], showErrorMessage: true, errorStyle: 'stop', errorTitle: 'Valeur non conforme', error: 'Choisissez une valeur dans la liste déroulante.' }; return v; });
          function writeRow(key, item, spare) {
            var rowLines = 1;
            ws.getCell(r, 1).value = 'R|' + (key || '');
            cols.forEach(function (c, i) {
              var cell = ws.getCell(r, 2 + i); var v = item ? cget(item, c) : null; cell.value = toCell(v, c.kind);
              border(cell); cell.numFmt = numFmt(c);
              if (c.locked && !spare) { applyStyle(cell, ST.lockedCell); } else { applyStyle(cell, spare ? ST.spare : ST.input); cell.protection = { locked: false }; if (validations[i]) cell.dataValidation = validations[i]; }
              if ((c.kind === 'text' && c.width >= 30) || c.kind === 'list') { cell.alignment = { wrapText: true, vertical: 'top' }; if (v) { var ln = 0; String(toCell(v, c.kind)).split('\n').forEach(function (part) { ln += Math.max(1, Math.ceil(part.length / Math.max(8, (c.width || 20) - 4))); }); if (ln > 1) rowLines = Math.max(rowLines, ln); } }
            });
            if (rowLines > 1) ws.getRow(r).height = Math.min(260, 14 * rowLines + 2);
            r++;
          }
          rows.forEach(function (rw) { writeRow(rw.key, rw.item, false); });
          var spare = blk.allowAdd ? (blk.spare || 3) : 0;
          for (var s = 0; s < spare; s++) writeRow('', null, true);
          ws.getCell(r, 1).value = 'E|'; r += 2;
          cols.forEach(function (c, i) { var colObj = ws.getColumn(2 + i); if (c.width && (colObj.width || 0) < c.width) colObj.width = c.width; });
        }
      });
      ws.getColumn(2).width = Math.max(ws.getColumn(2).width || 0, 44);
      protections.push(ws.protect(sheetPw, { selectLockedCells: true, selectUnlockedCells: true, formatColumns: true, formatRows: true, insertRows: true, deleteRows: true, sort: false, autoFilter: false, pivotTables: false, spinCount: 2000 }));
    });
    return Promise.all(protections).then(function () { return wb; });
  }
  function colName(n) { var s = ''; while (n > 0) { var m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; }

  /* ═════════════ LECTURE (xlsx-populate) ═════════════ */
  function cellVal(sheet, r, c) { try { var v = sheet.cell(r, c).value(); if (v && typeof v === 'object' && typeof v.text === 'function') return v.text(); return v === undefined ? null : v; } catch (e) { return null; } }
  function readWorkbook(wb) {
    // renvoie { sheets: {name: {fields: {path: {value, ref}}, tables: {blockId: {keys:[], rows:[{key, cells:{k: {value, ref}}, rowNum}]}}}}, sheetNames: [] }
    var out = { sheets: {}, sheetNames: [], stamp: null };
    wb.sheets().forEach(function (sh) {
      var name = sh.name();
      if (name === 'Lisez-moi') { var st = cellVal(sh, 1, 2); if (st && String(st).indexOf('EMPREINTE|') === 0) { var sp = String(st).split('|'); out.stamp = { hash: sp[1], date: sp[2] || '' }; } return; }
      if (name === '_listes') return;
      out.sheetNames.push(name);
      var S = { fields: {}, tables: {} }; out.sheets[name] = S;
      var used = sh.usedRange(); if (!used) return;
      var maxR = used.endCell().rowNumber(), maxC = used.endCell().columnNumber();
      var r = 1;
      while (r <= maxR) {
        var mk = cellVal(sh, r, 1); mk = mk == null ? '' : String(mk);
        if (mk.indexOf('F|') === 0) { S.fields[mk.slice(2)] = { value: cellVal(sh, r, 3), ref: name + '!C' + r }; r++; continue; }
        if (mk.indexOf('T|') === 0) {
          var id = mk.slice(2); var keys = null, rows = []; r++;
          while (r <= maxR) {
            var m2 = cellVal(sh, r, 1); m2 = m2 == null ? '' : String(m2);
            if (m2 === 'K|') { keys = []; for (var c = 2; c <= maxC; c++) { var kv = cellVal(sh, r, c); if (kv == null || kv === '') break; keys.push(String(kv)); } }
            else if (m2.indexOf('R|') === 0 && keys) { var row = { key: m2.slice(2), rowNum: r, cells: {} }; keys.forEach(function (k, i) { row.cells[k] = { value: cellVal(sh, r, 2 + i), ref: name + '!' + colName(2 + i) + r }; }); rows.push(row); }
            else if (m2 === 'E|') { r++; break; }
            r++;
          }
          S.tables[id] = { keys: keys || [], rows: rows };
          continue;
        }
        r++;
      }
    });
    return out;
  }

  /* ═════════════ APPLICATION ═════════════ */
  function applyImport(D0, parsed, options) {
    options = options || {};
    var D = clone(D0);
    var X0 = {}; EXTRAS.forEach(function (e) { if (options.extras && options.extras[e.key]) { D[e.key] = clone(options.extras[e.key]); X0[e.key] = JSON.stringify(D[e.key]); } });
    var spec = buildSpec(D);
    var changes = [], errors = [], warnings = [], added = [], removed = [];
    var stale = false;
    if (parsed.stamp && parsed.stamp.hash && fingerprint(D, spec) !== parsed.stamp.hash) { stale = true; warnings.push('Ce chiffrier a été produit avant la dernière modification des données publiées' + (parsed.stamp.date ? ' (chiffrier du ' + parsed.stamp.date.slice(0, 10) + ')' : '') + '. Les changements listés plus bas incluent donc peut-être des valeurs plus récentes de la plateforme qui seraient écrasées. Dans le doute, téléchargez un chiffrier à jour et reportez-y vos modifications.'); }
    EXTRAS.forEach(function (e) { if (!D[e.key] && (parsed.sheetNames || []).some(function (n) { return spec.every(function (sh) { return sh.name !== n; }) && (e.key === '_mada' ? /^Milieu - /.test(n) : /^Santé - /.test(n)); })) warnings.push('Le fichier ' + e.path + ' n\'a pas pu être chargé : les feuilles « ' + e.label + ' » du chiffrier sont ignorées.'); });
    var seenCompanies = {}, companySheets = 0, seenMembers = {}, memberSheets = 0, horsSeen = false;
    var newCompanies = [], newMembers = [];
    function chg(sheet, label, path, oldV, newV) { changes.push({ sheet: sheet, label: label, path: path, old: oldV, new: newV }); }

    spec.forEach(function (sh) {
      var S = parsed.sheets[sh.name]; if (!S) { warnings.push('Feuille « ' + sh.name + ' » absente du chiffrier : aucune modification pour cette feuille.'); return; }
      sh.blocks.forEach(function (blk) {
        if (blk.type === 'fields') {
          blk.items.forEach(function (it) {
            var f = S.fields[it.path]; if (!f) { warnings.push(sh.name + ' : champ « ' + it.label + ' » introuvable (ligne supprimée ?).'); return; }
            var res = fromCell(f.value, it); if (!res.ok) { errors.push(f.ref + ' - ' + it.label + ' : ' + res.error); return; }
            var oldV = getPath(D, it.path);
            if (!same(oldV, res.value, it.kind)) { setPath(D, it.path, res.value); chg(sh.name, it.label, it.path, oldV, res.value); }
          });
        } else if (blk.type === 'table') {
          var T = S.tables[blk.id]; if (!T) { warnings.push(sh.name + ' : tableau « ' + blk.title + ' » introuvable.'); return; }
          var cols = blk.columns; var byKey = {}; cols.forEach(function (c) { byKey[c.key] = c; });
          var keyCol = keyColOf(cols);
          // lecture des lignes
          var parsedRows = [];
          T.rows.forEach(function (row) {
            var item = {}, bad = false, blank = true;
            cols.forEach(function (c) {
              var cell = row.cells[c.key]; if (!cell) { item[c.key] = undefined; return; }
              if (!isBlank(cell.value)) blank = false;
              var res = fromCell(cell.value, c); if (!res.ok) { errors.push(cell.ref + ' - ' + blk.title + ' / ' + c.label + ' : ' + res.error); bad = true; return; }
              item[c.key] = res.value;
            });
            var keyBlank = isBlank(item[keyCol.key]);
            if (row.key === '' && (blank || keyBlank)) return; // ligne libre non utilisée
            if (bad) return;
            if (keyBlank && row.key !== '') { parsedRows.push({ key: row.key, deleted: true }); return; }
            parsedRows.push({ key: row.key, item: item, ref: row.cells[keyCol.key] ? row.cells[keyCol.key].ref : sh.name });
          });
          applyTable(D, sh, blk, parsedRows, cols, byKey);
        }
      });
    });

    function applyTable(D, sh, blk, parsedRows, cols, byKey) {
      var label = blk.title;
      function updateItem(existing, item, keyLabel) {
        cols.forEach(function (c) {
          if (c.locked) return; if (item[c.key] === undefined) return;
          var ov = cget(existing, c);
          if (!same(ov, item[c.key], c.kind)) { cset(existing, c, item[c.key]); chg(sh.name, keyLabel + ' · ' + c.label, blk.id + '.' + c.key, ov, item[c.key]); }
        });
      }
      switch (blk.custom) {
        case 'trends': case 'amPermits': case 'amConv': {
          var live = parsedRows.filter(function (p) { return !p.deleted; });
          var years = live.map(function (p) { return String(p.item.year); });
          var cur = tableRows(D, blk).map(function (x) { return x.key; });
          var dup = years.filter(function (y, i) { return years.indexOf(y) !== i; }); if (dup.length) { errors.push(sh.name + ' - ' + label + ' : année en double (' + dup.join(', ') + ')'); return; }
          if (blk.custom === 'trends') {
            var t = D.trends; var old = clone(t);
            t.years = years; t.totalJobs = live.map(function (p) { return p.item.totalJobs == null ? 0 : p.item.totalJobs; }); t.newBiz = live.map(function (p) { return p.item.newBiz == null ? 0 : p.item.newBiz; }); t.permitsMk = live.map(function (p) { return p.item.permitsMk == null ? 0 : p.item.permitsMk; });
            var secKeys = cols.filter(function (c) { return c.key.indexOf('sec:') === 0; }).map(function (c) { return c.key.slice(4); });
            t.bySector = {}; secKeys.forEach(function (k) { t.bySector[k] = live.map(function (p) { return p.item['sec:' + k] == null ? 0 : p.item['sec:' + k]; }); });
            if (JSON.stringify(old) !== JSON.stringify(t)) chg(sh.name, label, 'trends', old.years.join(', '), years.join(', ') + ' (séries mises à jour)');
          } else if (blk.custom === 'amPermits') {
            var p = D.amenagement.permits; var o2 = clone({ years: p.years, totalMk: p.totalMk });
            p.years = years; p.totalMk = live.map(function (x) { return x.item.totalMk == null ? 0 : x.item.totalMk; });
            if (JSON.stringify(o2) !== JSON.stringify({ years: p.years, totalMk: p.totalMk })) chg(sh.name, label, 'amenagement.permits', o2.totalMk.join(', '), p.totalMk.join(', '));
          } else {
            var c = D.amenagement.conversion; var o3 = clone({ y: c.years, a: c.chaletToResidence, b: c.residenceToChalet });
            c.years = years; c.chaletToResidence = live.map(function (x) { return x.item.chaletToResidence == null ? 0 : x.item.chaletToResidence; }); c.residenceToChalet = live.map(function (x) { return x.item.residenceToChalet == null ? 0 : x.item.residenceToChalet; });
            if (JSON.stringify(o3) !== JSON.stringify({ y: c.years, a: c.chaletToResidence, b: c.residenceToChalet })) chg(sh.name, label, 'amenagement.conversion', o3.a.join(', ') + ' / ' + o3.b.join(', '), c.chaletToResidence.join(', ') + ' / ' + c.residenceToChalet.join(', '));
          }
          return;
        }
        case 'demoPyr': {
          var m = getPath(D, 'municipalities[code=' + blk.code + ']'); if (!m) return; m.demo = m.demo || {}; m.demo.pyr = m.demo.pyr || [];
          var bands = D.demographie.bands;
          parsedRows.forEach(function (p) { if (p.deleted) return; var i = bands.indexOf(p.key); if (i < 0) return; var nv = p.item.n == null ? 0 : p.item.n; if (!same(m.demo.pyr[i], nv, 'int')) { chg(sh.name, 'Pyramide · ' + p.key, 'municipalities[' + blk.code + '].demo.pyr[' + i + ']', m.demo.pyr[i], nv); m.demo.pyr[i] = nv; } });
          return;
        }
        case 'demoTrend': {
          var m2 = getPath(D, 'municipalities[code=' + blk.code + ']'); if (!m2) return; m2.demo = m2.demo || {}; m2.demo.trend = m2.demo.trend || {};
          parsedRows.forEach(function (p) { if (p.deleted) return; var nv = p.item.pop; if (!same(m2.demo.trend[p.key], nv, 'int')) { chg(sh.name, 'Population ' + p.key, 'municipalities[' + blk.code + '].demo.trend.' + p.key, m2.demo.trend[p.key], nv); m2.demo.trend[p.key] = nv; } });
          return;
        }
        case 'demoProj': {
          var m3 = getPath(D, 'municipalities[code=' + blk.code + ']'); if (!m3) return; m3.demo = m3.demo || {}; m3.demo.proj = m3.demo.proj || {};
          parsedRows.forEach(function (p) { if (p.deleted) return; var o = m3.demo.proj[p.key] = m3.demo.proj[p.key] || {}; ['tot', 'a019', 'a2064', 'a65'].forEach(function (k) { if (!same(o[k], p.item[k], 'int')) { chg(sh.name, 'Projection ' + p.key + ' · ' + k, 'municipalities[' + blk.code + '].demo.proj.' + p.key + '.' + k, o[k], p.item[k]); o[k] = p.item[k]; } }); });
          return;
        }
        case 'companies': {
          companySheets++;
          var byId = {}; (D.companies || []).forEach(function (c) { byId[c.id] = c; });
          parsedRows.forEach(function (p) {
            if (p.deleted) { seenCompanies[p.key] = 'deleted'; return; }
            if (p.key && byId[p.key]) {
              var ex = byId[p.key]; seenCompanies[p.key] = true;
              if (ex.muni !== blk.muni) { chg(sh.name, p.item.name + ' · Municipalité', 'companies[' + p.key + '].muni', ex.muni, blk.muni); ex.muni = blk.muni; }
              updateItem(ex, p.item, p.item.name);
            } else {
              if (p.key && !byId[p.key]) warnings.push(p.ref + ' : identifiant « ' + p.key + ' » inconnu, l\'entreprise est traitée comme un ajout.');
              var nc = { id: null, name: p.item.name, muni: blk.muni, sector: p.item.sector || '', jobs: p.item.jobs == null ? 0 : p.item.jobs, status: p.item.status || 'actif', desc: p.item.desc || '', src: 'eco' };
              newCompanies.push(nc); added.push({ sheet: sh.name, type: 'Entreprise', name: nc.name + ' (' + blk.muni + ')' });
            }
          });
          return;
        }
        case 'membres': case 'tourHors': {
          if (blk.custom === 'membres') memberSheets++; else horsSeen = true;
          var isHors = blk.custom === 'tourHors';
          var list = D.tourisme.membres;
          var byNom = {}; list.forEach(function (m) { if (!!m.horsMRC === isHors && (isHors || m.muni === blk.muni)) byNom[m.nom] = m; });
          parsedRows.forEach(function (p) {
            if (p.deleted) { seenMembers[(isHors ? 'H|' : blk.muni + '|') + p.key] = 'deleted'; return; }
            var ex = p.key ? byNom[p.key] : null;
            if (ex) {
              seenMembers[(isHors ? 'H|' : blk.muni + '|') + p.key] = true;
              if (isHors && p.item.muni !== undefined && !same(ex.muni, p.item.muni, 'text')) { chg(sh.name, ex.nom + ' · Municipalité', 'membres.muni', ex.muni, p.item.muni); ex.muni = p.item.muni; }
              updateItem(ex, p.item, ex.nom);
            } else {
              var nm = { nom: p.item.nom, muni: isHors ? (p.item.muni || '') : blk.muni, horsMRC: isHors, categorie: p.item.categorie || '', grande: p.item.grande || '', sous: p.item.sous || '', section: '', responsable: p.item.responsable || '', tel: p.item.tel || '', courriel: p.item.courriel || '',
                camping: p.item.camping || 0, chGite: p.item.chGite || 0, chHotel: p.item.chHotel || 0, chalets: p.item.chalets || 0, employes: p.item.employes || '' };
              newMembers.push(nm); added.push({ sheet: sh.name, type: 'Membre touristique', name: nm.nom + ' (' + nm.muni + ')' });
            }
          });
          return;
        }
        case 'dict': {
          var dico = getPath(D, blk.path); if (!dico) { warnings.push(sh.name + ' : liste « ' + blk.path + ' » absente des données.'); return; }
          var vus = {};
          parsedRows.forEach(function (p) {
            if (p.deleted) { vus[p.key] = true; if (dico[p.key]) { removed.push({ sheet: sh.name, type: label, name: String(p.key) }); delete dico[p.key]; } return; }
            if (p.key && dico[p.key]) { vus[p.key] = true; updateItem(dico[p.key], p.item, p.key); return; }
            var nk = normText(p.item._k).replace(/[^A-Za-z0-9_\-]/g, '');
            if (!nk) { var n = 1; while (dico[blk.prefix + n]) n++; nk = blk.prefix + n; }
            if (dico[nk]) { errors.push(p.ref + ' - ' + label + ' : l\'identifiant « ' + nk + ' » existe déjà.'); return; }
            var nv = {}; cols.forEach(function (c) { if (c.key !== '_k' && !isBlank(p.item[c.key])) nv[c.key] = p.item[c.key]; });
            dico[nk] = nv; vus[nk] = true; added.push({ sheet: sh.name, type: label, name: nk + ' · ' + String(p.item[keyColOf(cols).key]) });
          });
          Object.keys(dico).forEach(function (k) { if (!vus[k]) { removed.push({ sheet: sh.name, type: label, name: k }); delete dico[k]; } });
          return;
        }
        default: {
          var arr = getPath(D, blk.path); if (!arr) { warnings.push(sh.name + ' : liste « ' + blk.path + ' » absente des données.'); return; }
          var existing = tableRows(D, blk); var exByKey = {}; existing.forEach(function (x) { exByKey[x.key] = x.item; });
          var result = [], seen = {};
          var nameOf = function (it, k) { var v = it ? cget(it, keyColOf(cols)) : null; v = isBlank(v) ? String(k) : String(v); return v.length > 80 ? v.slice(0, 77) + '…' : v; };
          parsedRows.forEach(function (p) {
            if (p.deleted) { seen[p.key] = true; if (exByKey[p.key]) removed.push({ sheet: sh.name, type: label, name: nameOf(exByKey[p.key], p.key) }); return; }
            if (p.key && exByKey[p.key]) { var ex = exByKey[p.key]; seen[p.key] = true; updateItem(ex, p.item, String(p.item[keyColOf(cols).key])); result.push(ex); }
            else {
              if (!blk.allowAdd) { warnings.push(p.ref + ' : ajout non permis dans « ' + label + ' », ligne ignorée.'); return; }
              var ni = blk.newItem ? blk.newItem(D, parsedRows) : {}; cols.forEach(function (c) { if (item_defined(p.item[c.key])) cset(ni, c, p.item[c.key]); });
              result.push(ni); added.push({ sheet: sh.name, type: label, name: String(p.item[keyColOf(cols).key]) });
            }
          });
          existing.forEach(function (x) { if (!seen[x.key]) { if (blk.allowAdd) removed.push({ sheet: sh.name, type: label, name: nameOf(x.item, x.key) }); else result.push(x.item); } });
          if (!blk.allowAdd) { // conserver l'ordre d'origine
            result = existing.map(function (x) { return x.item; });
          }
          // réécriture dans D
          arr.length = 0; result.forEach(function (it) { arr.push(blk.scalar ? it.v : it); });
        }
      }
    }
    function item_defined(v) { return v !== undefined; }
    function keyColOf(cols) { return cols.filter(function (c) { return c.required; })[0] || cols[0]; }

    // Entreprises : suppressions et ajouts
    if (companySheets > 0) {
      var muniSheetsSeen = {}; spec.forEach(function (sh) { if (sh.kind === 'muni' && parsed.sheets[sh.name]) muniSheetsSeen[sh.muni] = true; });
      var kept = [];
      (D.companies || []).forEach(function (c) {
        if (c.src === 'tourisme') return; // régénérées plus bas
        if (seenCompanies[c.id] === true) { kept.push(c); return; }
        if (!muniSheetsSeen[c.muni]) { kept.push(c); return; } // feuille absente : on conserve
        removed.push({ sheet: safeSheetName(c.muni), type: 'Entreprise', name: c.name + ' (' + c.muni + ')' });
      });
      var maxId = 0; kept.forEach(function (c) { var mm = /^c(\d+)$/.exec(c.id); if (mm) maxId = Math.max(maxId, parseInt(mm[1], 10)); });
      newCompanies.forEach(function (c) { maxId++; c.id = 'c' + pad(maxId, 2); kept.push(c); });
      D.companies = kept;
    }
    // Membres touristiques
    if (memberSheets > 0 || horsSeen) {
      var muniSeen2 = {}; spec.forEach(function (sh) { if (sh.kind === 'muni' && parsed.sheets[sh.name]) muniSeen2[sh.muni] = true; });
      var keptM = [];
      D.tourisme.membres.forEach(function (m) {
        var k = (m.horsMRC ? 'H|' : m.muni + '|') + m.nom;
        if (seenMembers[k] === true) { keptM.push(m); return; }
        if (m.horsMRC ? !horsSeen : !muniSeen2[m.muni]) { keptM.push(m); return; }
        removed.push({ sheet: m.horsMRC ? 'MRC - Tourisme' : safeSheetName(m.muni), type: 'Membre touristique', name: m.nom + ' (' + m.muni + ')' });
      });
      newMembers.forEach(function (m) { keptM.push(m); });
      D.tourisme.membres = keptM;
    }
    // renommage de secteur → entreprises liées
    (D0.sectors || []).forEach(function (s0) { var s1 = (D.sectors || []).filter(function (s) { return s.id === s0.id; })[0]; if (s1 && s1.name !== s0.name) { (D.companies || []).forEach(function (c) { if (c.sector === s0.name) c.sector = s1.name; }); } });

    checkRefs(D, warnings);
    var touched = changes.length || added.length || removed.length;
    if (!errors.length) { recomputeDerived(D, D0); restoreUntouched(D, D0); }
    /* Sans changement, les données d'origine sont rendues telles quelles : un chiffrier intact laisse les fichiers identiques. */
    if (!touched) { D = clone(D0); Object.keys(X0).forEach(function (k) { D[k] = JSON.parse(X0[k]); }); }
    var now = new Date(), today = now.getFullYear() + '-' + pad(now.getMonth() + 1, 2) + '-' + pad(now.getDate(), 2);   // date locale, et non UTC
    if (D.meta && touched && same(D.meta.updatedDate, D0.meta.updatedDate, 'text')) D.meta.updatedDate = today;
    /* Détache les fichiers de data/ : ils ne doivent jamais se retrouver dans data.json. */
    var extras = {}, extrasChanged = {};
    EXTRAS.forEach(function (e) {
      if (D[e.key] === undefined) return;
      var x = D[e.key]; delete D[e.key];
      extrasChanged[e.key] = JSON.stringify(x) !== X0[e.key];
      if (extrasChanged[e.key] && x.meta) { var o = options.extras[e.key].meta || {}; if (e.key === '_apprenant' && x.meta.maj === o.maj) x.meta.maj = today; if (e.key === '_mada' && x.meta.integration === o.integration) x.meta.integration = today; }
      extras[e.key] = x;
    });
    return { data: D, extras: extras, extrasChanged: extrasChanged, stale: stale, changes: changes, errors: errors, warnings: warnings, added: added, removed: removed, counts: { changes: changes.length, added: added.length, removed: removed.length, errors: errors.length, warnings: warnings.length } };
  }

  /* Fidélité des données : recomputeDerived recalcule tous les champs dérivés, ce qui peut déplacer une décimale
     d'arrondi ou l'ordre d'égalités dans un domaine auquel la mise à jour n'a pas touché. Quand les données
     d'entrée d'un domaine sont identiques à celles d'origine, ses champs dérivés d'origine sont donc remis en place. */
  function restoreUntouched(D, D0) {
    function sig(v) { return JSON.stringify(v); }
    function put(dst, src, keys) { if (!dst || !src) return; keys.forEach(function (k) { if (src[k] === undefined) delete dst[k]; else dst[k] = clone(src[k]); }); }
    var by0 = {}; (D0.municipalities || []).forEach(function (m) { by0[m.code] = m; });
    (D.municipalities || []).forEach(function (m) { var o = by0[m.code]; if (o && o.pop === m.pop && o.surface === m.surface) put(m, o, ['density']); });
    function demoIn(X) { return sig((X.municipalities || []).map(function (m) { return [m.code, m.demo && m.demo.pyr, m.demo && m.demo.agg, m.demo && m.demo.trend, m.demo && m.demo.proj]; })); }
    if (D.demographie && D0.demographie && D0.demographie.mrc && demoIn(D) === demoIn(D0)) put(D.demographie.mrc, D0.demographie.mrc, ['pyr', 'agg', 'trend', 'proj']);
    if (D.tourisme && D0.tourisme && D0.tourisme.membres) {
      var mk = ['nom', 'muni', 'horsMRC', 'categorie', 'grande', 'sous', 'chHotel', 'chGite', 'camping', 'chalets'];
      var tourIn = function (X) { return sig([X.tourisme.annee, (X.tourisme.membres || []).map(function (m) { return mk.map(function (k) { return m[k] == null ? '' : m[k]; }); }), (X.companies || []).filter(function (c) { return c.src !== 'tourisme'; }).map(function (c) { return normKey(c.name); })]); };
      if (tourIn(D) === tourIn(D0)) {
        put(D.tourisme, D0.tourisme, ['parMuni', 'agregats', 'parGrande', 'parCategorie', 'parSection', 'horsMuni']);
        D.tourisme.membres.forEach(function (m, i) { put(m, D0.tourisme.membres[i], ['section']); });
        D.companies = (D.companies || []).filter(function (c) { return c.src !== 'tourisme'; }).concat(clone((D0.companies || []).filter(function (c) { return c.src === 'tourisme'; })));
      }
    }
    var lgIn = function (X) { return sig(((X.logements && X.logements.parMuni) || []).map(function (x) { return x.logements && x.logements.total; })); };
    if (D.logements && D0.logements && lgIn(D) === lgIn(D0)) put(D.logements.agregats, D0.logements.agregats || {}, ['logementsTotal']);
    if (D.climat && D0.climat && D0.climat.parMuni) {
      var ck = ['res', 'ci', 'ind', 'agri', 'transp', 'mr', 'pop', 'pop36', 'cheptel', 'haCult'];
      var clIn = function (X) { return sig((X.climat.parMuni || []).map(function (x) { return [x.muni].concat(ck.map(function (k) { return x[k] || 0; })); })); };
      if (clIn(D) === clIn(D0)) {
        var K = D.climat, K0 = D0.climat, pm0 = {}; K0.parMuni.forEach(function (x) { pm0[x.muni] = x; });
        K.parMuni.forEach(function (x) { put(x, pm0[x.muni], ['res', 'ci', 'ind', 'agri', 'transp', 'mr', 'total', 'atcl', 'perCap', 'varPop', 'dom', 'domPct', 'dechetsT', 'partMrc']); });
        if (K0.agregats) put(K.agregats, K0.agregats, ['totalGlobal', 'totalAtcl', 'pop2024', 'pop2036', 'varPop2036', 'perCapGlobal', 'perCapAtcl', 'cheptelTotal', 'haCultivees']);
        var sec0 = {}; (K0.secteurs || []).forEach(function (x) { sec0[x.label] = x; });
        if (K0.secteurs) { var cur = {}; (K.secteurs || []).forEach(function (x) { cur[x.label] = x; }); K.secteurs = K0.secteurs.map(function (x) { var c = clone(x); if (cur[x.label] && cur[x.label].color) c.color = cur[x.label].color; return c; }); } else delete K.secteurs;
        put(K.transport, K0.transport, ['total', 'partMrc', 'perCap']); put(K.agriculture, K0.agriculture, ['total', 'partMrc', 'haTotal', 'cheptel']); put(K.matieres, K0.matieres, ['total', 'partMrc']);
      }
    }
  }

  /* Empreinte des valeurs que porte le chiffrier. Elle est inscrite dans le fichier à sa génération; à l'import,
     un écart avec les données en vigueur signale que la plateforme a changé depuis (chiffrier périmé). */
  function fingerprint(D, spec) {
    var h = 0x811c9dc5;
    function add(str) { for (var i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = (h + ((h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24))) >>> 0; } }
    function val(v, kind) { var c = toCell(v, kind); if (c === null || c === undefined) return ''; if (typeof c === 'number') return String(Math.round(c * 1e6) / 1e6); return normText(c); }
    (spec || buildSpec(D)).forEach(function (sh) {
      sh.blocks.forEach(function (blk) {
        if (blk.type === 'fields') blk.items.forEach(function (it) { add(it.path + '=' + val(getPath(D, it.path), it.kind) + '\u0001'); });
        else tableRows(D, blk).forEach(function (rw) { add(blk.id + '#' + rw.key + ':'); blk.columns.forEach(function (c) { add(val(cget(rw.item, c), c.kind) + '\u0002'); }); });
      });
    });
    return ('0000000' + h.toString(16)).slice(-8);
  }

  /* Renvois entre sections : un identifiant inconnu n'empêche pas l'import, mais il est signalé. */
  function checkRefs(D, warnings) {
    var dets = {}; ((D.sante && D.sante.determinants) || []).forEach(function (d) { dets[d.id] = 1; });
    function det(v, ou) { if (!isBlank(v) && !dets[v]) warnings.push(ou + ' : le déterminant « ' + v + ' » n\'existe pas dans la feuille « MRC - Santé ».'); }
    ((D.sante && D.sante.links) || []).forEach(function (l) { det(l.det, 'Liens du pilier Santé (' + l.from + ')'); });
    ((D.sante && D.sante.leviers) || []).forEach(function (l) { (l.determinants || []).forEach(function (x) { det(x, 'Leviers (' + l.name + ')'); }); });
    if (D._mada) (D._mada.axes || []).forEach(function (a) { det(a.det, 'Constats MADA, axe ' + a.nom); });
    if (D._apprenant) {
      var A = D._apprenant, src = A.sources || {};
      function s(v, ou) { if (!isBlank(v) && !src[v]) warnings.push(ou + ' : la source « ' + v + ' » n\'existe pas dans le tableau des sources (feuille « Santé - Apprenant »).'); }
      (A.enjeux || []).forEach(function (e) {
        det(e.det, 'Enjeu ' + e.nom);
        ['savoirs', 'deliberation', 'decision', 'suivi', 'ajustement'].forEach(function (k) { (e[k] || []).forEach(function (x) { s(x.src, 'Enjeu ' + e.nom); }); });
        if (e.equite) s(e.equite.src, 'Enjeu ' + e.nom + ' (équité)');
      });
    }
  }

  /* ═════════════ CHAMPS DÉRIVÉS ═════════════ */
  function recomputeDerived(D, D0) {
    // densité
    (D.municipalities || []).forEach(function (m) { if (m.pop && m.surface) m.density = round(m.pop / m.surface, 1); });
    // démographie MRC = somme des municipalités
    if (D.demographie && D.municipalities) {
      var dm = D.demographie, bands = dm.bands || [];
      var mrc = { pyr: bands.map(function () { return 0; }), agg: { a017: 0, a1864: 0, a65: 0, tot: 0 }, trend: {}, proj: {} };
      (dm.trendYears || []).forEach(function (y) { mrc.trend[String(y)] = 0; });
      (dm.projYears || []).forEach(function (y) { mrc.proj[String(y)] = { tot: 0, a019: 0, a2064: 0, a65: 0 }; });
      D.municipalities.forEach(function (m) {
        var d = m.demo; if (!d) return;
        (d.pyr || []).forEach(function (v, i) { mrc.pyr[i] += (v || 0); });
        ['a017', 'a1864', 'a65', 'tot'].forEach(function (k) { mrc.agg[k] += ((d.agg || {})[k] || 0); });
        Object.keys(mrc.trend).forEach(function (y) { mrc.trend[y] += ((d.trend || {})[y] || 0); });
        Object.keys(mrc.proj).forEach(function (y) { var p = (d.proj || {})[y] || {}; ['tot', 'a019', 'a2064', 'a65'].forEach(function (k) { mrc.proj[y][k] += (p[k] || 0); }); });
      });
      dm.mrc = dm.mrc || {}; dm.mrc.pyr = mrc.pyr; dm.mrc.agg = mrc.agg; dm.mrc.trend = mrc.trend; dm.mrc.proj = mrc.proj;
    }
    // tourisme
    if (D.tourisme && D.tourisme.membres) {
      var T = D.tourisme, M = T.membres, annee = T.annee || '';
      var muniOrder = (D.municipalities || []).map(function (m) { return m.name; });
      var pm = {}; muniOrder.forEach(function (n) { pm[n] = { muni: n, count: 0, heberg: 0, resto: 0, activites: 0, commerces: 0, chambres: 0, camping: 0, chalets: 0 }; });
      var hors = {}, horsOrder = [], grande = {}, categ = {}, section = {}, sectionOrder = [], categOrder = [];
      var ag = { membres: M.length, membresMRC: 0, horsMRC: 0, municipalitesCouvertes: 0, chambresHotel: 0, chambresGite: 0, empCamping: 0, chalets: 0 };
      M.forEach(function (m) {
        if (!m.section || m.section.indexOf(m.grande) !== 0) m.section = (m.sous && m.sous !== m.grande && m.grande !== 'Autres commerces et services') ? m.grande + ' - ' + m.sous : m.grande;
        ag.chambresHotel += (m.chHotel || 0); ag.chambresGite += (m.chGite || 0); ag.empCamping += (m.camping || 0); ag.chalets += (m.chalets || 0);
        grande[m.grande] = (grande[m.grande] || 0) + 1;
        if (!categ[m.categorie]) categOrder.push(m.categorie); categ[m.categorie] = (categ[m.categorie] || 0) + 1;
        if (!section[m.section]) sectionOrder.push(m.section); section[m.section] = (section[m.section] || 0) + 1;
        if (m.horsMRC) { ag.horsMRC++; if (!hors[m.muni]) horsOrder.push(m.muni); hors[m.muni] = (hors[m.muni] || 0) + 1; return; }
        ag.membresMRC++;
        var p = pm[m.muni]; if (!p) { p = pm[m.muni] = { muni: m.muni, count: 0, heberg: 0, resto: 0, activites: 0, commerces: 0, chambres: 0, camping: 0, chalets: 0 }; muniOrder.push(m.muni); }
        p.count++; if (m.grande === 'Où dormir') p.heberg++; else if (m.grande === 'Où manger') p.resto++; else if (m.grande === 'Quoi faire') p.activites++; else p.commerces++;
        p.chambres += (m.chHotel || 0) + (m.chGite || 0); p.camping += (m.camping || 0); p.chalets += (m.chalets || 0);
      });
      var pmList = muniOrder.map(function (n) { return pm[n]; }).filter(Boolean);
      ag.municipalitesCouvertes = pmList.filter(function (p) { return p.count > 0; }).length;
      T.parMuni = pmList.slice().sort(function (a, b) { return b.count - a.count || a.muni.localeCompare(b.muni, 'fr'); });
      T.agregats = ag;
      var oldColors = {}; (T.parGrande || []).forEach(function (g) { oldColors[g.label] = g.color; });
      T.parGrande = TOUR_GRANDE.filter(function (g) { return grande[g]; }).map(function (g) { return { label: g, count: grande[g], color: oldColors[g] || TOUR_GRANDE_COLORS[g] || '#374151' }; });
      T.parCategorie = categOrder.map(function (k) { return { label: k, count: categ[k] }; }).sort(function (a, b) { return b.count - a.count; });
      T.parSection = sectionOrder.map(function (k) { return { label: k, count: section[k] }; }).sort(function (a, b) { return b.count - a.count; });
      T.horsMuni = horsOrder.map(function (k) { return { muni: k, count: hors[k] }; }).sort(function (a, b) { return b.count - a.count; });
      // fiches « tourisme » de la liste d'entreprises
      var eco = (D.companies || []).filter(function (c) { return c.src !== 'tourisme'; });
      var ecoNames = {}; eco.forEach(function (c) { ecoNames[normKey(c.name)] = true; });
      var n = 0, tour = [];
      M.forEach(function (m) {
        if (m.horsMRC || ecoNames[normKey(m.nom)]) return;
        n++;
        var desc = m.categorie + ((m.sous && m.sous !== m.categorie) ? ' - ' + m.sous : '') + '. Membre Tourisme Région de Mégantic ' + annee;
        if (m.chHotel) desc += ' · ' + m.chHotel + ' chambres'; if (m.chGite) desc += ' · ' + m.chGite + ' ch. (gîte)'; if (m.camping) desc += ' · ' + m.camping + ' empl. camping'; if (m.chalets) desc += ' · ' + m.chalets + ' chalets';
        tour.push({ id: 't' + pad(n, 3), name: m.nom, muni: m.muni, sector: TOUR_SECTOR[m.grande] || 'Tourisme · Attraits & activités', jobs: 0, status: 'tourisme', src: 'tourisme', desc: desc + '.' });
      });
      D.companies = eco.concat(tour);
    }
    // logements
    if (D.logements && D.logements.parMuni) {
      var tot = 0, any = false; D.logements.parMuni.forEach(function (x) { var v = x.logements && x.logements.total; if (v != null) { tot += v; any = true; } });
      D.logements.agregats = D.logements.agregats || {}; if (any) D.logements.agregats.logementsTotal = tot;
    }
    // climat
    if (D.climat && D.climat.parMuni) {
      var K = D.climat, pmc = K.parMuni, sums = { res: 0, ci: 0, ind: 0, agri: 0, transp: 0, mr: 0 }, popT = 0, pop36T = 0, chep = 0, ha = 0;
      pmc.forEach(function (x) {
        ['res', 'ci', 'ind', 'agri', 'transp', 'mr'].forEach(function (k) { x[k] = x[k] == null ? 0 : x[k]; sums[k] += x[k]; });
        x.total = round(x.res + x.ci + x.ind + x.agri + x.transp + x.mr, 1); x.atcl = round(x.res + x.ci + x.transp + x.mr, 1);
        x.perCap = x.pop ? round(x.total / x.pop, 2) : null; x.varPop = (x.pop && x.pop36 != null) ? round(100 * (x.pop36 - x.pop) / x.pop, 1) : null;
        var best = null; CLIMAT_SECTEURS.forEach(function (s) { if (best === null || x[s.key] > x[best.key]) best = s; }); x.dom = best ? best.label : ''; x.domPct = (best && x.total) ? round(100 * x[best.key] / x.total, 1) : 0;
        x.dechetsT = x.mr; popT += (x.pop || 0); pop36T += (x.pop36 || 0); chep += (x.cheptel || 0); ha += (x.haCult || 0);
      });
      var totalG = round(sums.res + sums.ci + sums.ind + sums.agri + sums.transp + sums.mr, 1), totalA = round(sums.res + sums.ci + sums.transp + sums.mr, 1);
      pmc.forEach(function (x) { x.partMrc = totalG ? round(100 * x.total / totalG, 2) : 0; });
      var A = K.agregats = K.agregats || {};
      A.totalGlobal = totalG; A.totalAtcl = totalA; A.pop2024 = popT; A.pop2036 = pop36T; A.varPop2036 = popT ? round(100 * (pop36T - popT) / popT, 1) : null;
      A.perCapGlobal = popT ? round(totalG / popT, 2) : null; A.perCapAtcl = popT ? round(totalA / popT, 2) : null; A.cheptelTotal = chep; A.haCultivees = round(ha, 1);
      var oldSec = {}; (K.secteurs || []).forEach(function (s) { oldSec[s.label] = s; });
      K.secteurs = CLIMAT_SECTEURS.map(function (s) { var t = round(sums[s.key], 1); return { label: s.label, t: t, pct: totalG ? round(100 * t / totalG, 1) : 0, color: (oldSec[s.label] || {}).color || s.color }; });
      if (K.transport) { K.transport.total = round(sums.transp, 1); K.transport.partMrc = totalG ? round(100 * sums.transp / totalG, 1) : 0; K.transport.perCap = popT ? round(sums.transp / popT, 2) : null; }
      if (K.agriculture) { K.agriculture.total = round(sums.agri, 1); K.agriculture.partMrc = totalG ? round(100 * sums.agri / totalG, 1) : 0; K.agriculture.haTotal = round(ha, 1); K.agriculture.cheptel = chep; }
      if (K.matieres) { K.matieres.total = round(sums.mr, 1); K.matieres.partMrc = totalG ? round(100 * sums.mr / totalG, 1) : 0; }
    }
  }

  /* résumé lisible d'un changement */
  function fmtVal(v) { if (v === null || v === undefined || v === '') return '—'; if (typeof v === 'boolean') return v ? 'Oui' : 'Non'; if (typeof v === 'number') return String(v).replace('.', ','); var s = String(v); return s.length > 70 ? s.slice(0, 67) + '…' : s; }

  return { VERSION: VERSION, EXTRAS: EXTRAS, compose: compose, serialize: serialize, fingerprint: fingerprint, buildSpec: buildSpec, buildWorkbook: buildWorkbook, readWorkbook: readWorkbook, applyImport: applyImport, recomputeDerived: recomputeDerived, getPath: getPath, setPath: setPath, fmtVal: fmtVal, safeSheetName: safeSheetName };
});

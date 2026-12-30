/** `propriétaire/nom` ; les segments `.` et `..` sont refusés (ils changeraient le chemin de l'URL). */
export const REPO = /^(?!\.\.?\/)[A-Za-z0-9_.-]+\/(?!\.\.?$)[A-Za-z0-9_.-]+$/;

/** Lien affiché : github.com en https, sans caractère qui sortirait du lien. */
export const GITHUB_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.\-/]+$/;

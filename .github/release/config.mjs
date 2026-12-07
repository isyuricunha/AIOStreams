// Semantic Release uses the real Conventional Commits analyzer and notes
// generator. The wrapper only excludes commits predating Venaryo's fork line.
import { fileURLToPath } from 'node:url';

export const forkBoundary = '8582a326dade7c82e74a5843c7043d5125aa0b6a';
export const repository = 'https://github.com/isyuricunha/Venaryo.git';
export const branch = 'Venaryo';
const conventional = fileURLToPath(
  new URL('./conventional.mjs', import.meta.url)
);
const github = fileURLToPath(import.meta.resolve('@semantic-release/github'));
const finalGate = fileURLToPath(new URL('./final-gate.mjs', import.meta.url));

export function releaseConfig() {
  return {
    repositoryUrl: repository,
    branches: [branch],
    tagFormat: 'venaryo-v${version}',
    plugins: [
      [conventional, { forkBoundary }],
      [
        github,
        {
          successCommentCondition: false,
          failCommentCondition: false,
          releaseNameTemplate: 'Venaryo ${nextRelease.version}',
          releasedLabels: false,
          labels: false,
        },
      ],
      finalGate,
    ],
  };
}

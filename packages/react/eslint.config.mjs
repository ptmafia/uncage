import root from '../../eslint.config.js';

/**
 * The main entry runs in browsers, React Native and extensions: no DOM / browser globals outside
 * `src/web/**` (platform code goes in the `@uncage/react/web` and `@uncage/react/native` adapters).
 */
export const DOM_GLOBALS = ['window', 'document', 'navigator', 'localStorage', 'sessionStorage', 'location', 'addEventListener'];

export default [
  ...root,
  {
    files: ['src/**/*.{ts,tsx}'],
    ignores: ['src/web/**'],
    languageOptions: { globals: { self: 'readonly' } },
    rules: {
      'no-restricted-globals': [
        'error',
        {
          checkGlobalObject: true,
          globals: DOM_GLOBALS.map((name) => ({
            name,
            message: `No DOM globals in @uncage/react: inject a platform adapter, or put web-only code in src/web/.`,
          })),
        },
      ],
    },
  },
];

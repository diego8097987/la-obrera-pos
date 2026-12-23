import firebaseRulesPlugin from '@firebase/eslint-plugin-security-rules';

export default [
  {
    ignores: [
      'dist/**/*',
      'release/**/*',
      'node_modules/**/*',
      'src/**/*',
      'public/**/*',
      'functions/**/*',
      'electron/**/*',
      'scripts/**/*',
      'build/**/*',
    ],
  },
  firebaseRulesPlugin.configs['flat/recommended'],
];

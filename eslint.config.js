import js from "@eslint/js";
import globals from "globals";
import prettier from "eslint-config-prettier";
import jsdoc from "eslint-plugin-jsdoc";
import tseslint from "typescript-eslint";

/** The published code of all packages, without tests and type checks. */
const packageSource = {
  files: ["packages/**/*.js"],
  ignores: ["**/tests/**", "**/*.test.js", "**/type-check.js"]
};

export default [
  {
    // ".*/" matches only in the root, so docs/.vitepress is not ignored.
    ignores: [".*/", "docs/.vitepress/dist/", "docs/.vitepress/cache/"]
  },
  js.configs.recommended,
  {
    linterOptions: { reportUnusedDisableDirectives: "error" },
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.node,
        ...globals.es2021
      }
    },
    rules: {
      "no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_"
        }
      ],
      "no-const-assign": "error",
      "no-debugger": "error",
      "no-unreachable": "error",
      eqeqeq: ["error", "always"],
      "guard-for-in": "error",
      "no-empty": "error",
      "no-eval": "error",
      "no-floating-decimal": "error",
      "no-new-wrappers": "error",
      "no-param-reassign": "error",
      "no-proto": "error",
      "no-script-url": "error",
      "no-throw-literal": "error",
      "no-useless-call": "error",
      "no-useless-concat": "error",
      "no-void": ["error", { allowAsStatement: true }],
      "no-with": "error",
      "prefer-const": "error",
      strict: ["error", "global"],
      yoda: "error"
    }
  },
  prettier,
  {
    // eslint-config-prettier disables this rule, so it must come later.
    rules: { curly: ["error", "all"] }
  },
  {
    ...packageSource,
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: "./tsconfig.source.json",
        tsconfigRootDir: import.meta.dirname
      }
    },
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: {
      "no-console": ["error", { allow: ["warn", "error"] }],
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      "@typescript-eslint/return-await": ["error", "in-try-catch"],
      "@typescript-eslint/ban-ts-comment": [
        "error",
        { "ts-nocheck": "allow-with-description" }
      ]
    }
  },
  {
    files: ["packages/*/src/**/*.js"],
    plugins: { jsdoc },
    rules: {
      "jsdoc/require-jsdoc": [
        "error",
        {
          publicOnly: true,
          require: {
            FunctionDeclaration: true,
            MethodDefinition: true,
            ClassDeclaration: true
          },
          checkConstructors: false,
          checkGetters: false
        }
      ],
      "jsdoc/require-param": ["error", { checkConstructors: false }],
      "jsdoc/require-returns": ["error", { checkConstructors: false }]
    }
  }
];

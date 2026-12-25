import { globSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import js from "@eslint/js";
import globals from "globals";
import prettier from "eslint-config-prettier";
import jsdoc from "eslint-plugin-jsdoc";
import n from "eslint-plugin-n";
import tseslint from "typescript-eslint";

/** The published code of all packages, without tests and type checks. */
const packageSource = {
  files: ["packages/**/*.js"],
  ignores: ["**/tests/**", "**/*.test.js", "**/type-check.js"]
};

/** The code that is not published, but that runs promises. */
const developmentSource = {
  files: [
    "**/*.test.js",
    "**/tests/**/*.js",
    "examples/**/*.js",
    "bench/**/*.js",
    "scripts/**/*.js"
  ]
};

const typeInformation = {
  parser: tseslint.parser,
  parserOptions: {
    project: "./tsconfig.lint.json",
    tsconfigRootDir: import.meta.dirname
  }
};

const manifests = globSync("packages/{core,*/*}/package.json", {
  cwd: import.meta.dirname
});

// n/no-extraneous-import also accepts the dependencies of the workspace root,
// which users of a package do not get.
const declaredImports = manifests.map((manifest) => {
  const { dependencies, peerDependencies } = JSON.parse(
    readFileSync(new URL(manifest, import.meta.url), "utf8")
  );
  const declared = Object.keys({ ...dependencies, ...peerDependencies });
  const undeclared = `^(?!\\.|node:|bun:|(bun|${declared.join("|")})(/|$))`;
  // The source of core is in a subdirectory, that of the other packages is not.
  const outside = manifest.startsWith("packages/core/")
    ? "(\\.\\./){2}"
    : "\\.\\./";
  const undeclaredType = `${undeclared}|^${outside}`;
  const message =
    "Declare it as a dependency or peer dependency of this package.";
  // A selector cannot contain a slash in a regular expression.
  const literal = `Literal[value=/${undeclared.replaceAll("/", "\\x2F")}/]`;
  return {
    files: [`${dirname(manifest)}/**/*.js`],
    ignores: packageSource.ignores,
    plugins: { jsdoc },
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [{ regex: undeclared, message }]
        }
      ],
      "jsdoc/no-restricted-syntax": [
        "error",
        {
          contexts: [
            {
              context: "any",
              comment: `JsdocBlock:has(JsdocTypeImport > JsdocTypeStringValue[value=/${undeclaredType.replaceAll("/", "\\x2F")}/])`,
              message:
                "The published types contain this import. Import only from this package and its declared dependencies."
            },
            {
              context: "any",
              comment: 'JsdocBlock:has(JsdocTag[tag="import"])',
              message:
                "Use import() in the type. The lint rules do not read the @import tag."
            }
          ]
        }
      ],
      // The stores load their drivers with require().
      "no-restricted-syntax": [
        "error",
        {
          selector: `CallExpression[callee.name="require"] > ${literal}`,
          message
        },
        { selector: `ImportExpression > ${literal}`, message }
      ]
    }
  };
});

// The rules compare resolved paths, so they find relative imports and package
// names. They also apply to tests, but framework tests can use a store.
const packageBoundaries = manifests.map((manifest) => {
  const directory = dirname(manifest);
  const forbidden = directory.startsWith("packages/frameworks/")
    ? ["packages/frameworks/**"]
    : ["packages/frameworks/**", "packages/stores/**"];
  const restrictions = [
    {
      name: [
        ...forbidden.map((glob) => `${import.meta.dirname}/${glob}`),
        `!${import.meta.dirname}/${directory}/**`
      ],
      message:
        "Core must not depend on frameworks or stores, and these must not depend on each other."
    }
  ];
  return {
    files: [`${directory}/**/*.js`],
    rules: {
      "n/no-restricted-import": ["error", restrictions],
      "n/no-restricted-require": ["error", restrictions]
    }
  };
});

export default [
  {
    // ".*/" matches only in the root, so docs/.vitepress is not ignored.
    ignores: [".*/", "docs/.vitepress/dist/", "docs/.vitepress/cache/"]
  },
  js.configs.recommended,
  {
    linterOptions: { reportUnusedDisableDirectives: "error" },
    plugins: { n },
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.nodeBuiltin,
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
      "n/prefer-node-protocol": "error",
      "prefer-const": "error",
      strict: ["error", "global"],
      yoda: "error"
    }
  },
  {
    files: ["**/*.cjs"],
    languageOptions: { globals: globals.node }
  },
  prettier,
  {
    // eslint-config-prettier disables this rule, so it must come later.
    rules: { curly: ["error", "all"] }
  },
  {
    ...packageSource,
    languageOptions: typeInformation,
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: {
      "no-console": ["error", { allow: ["warn", "error"] }],
      "n/no-unpublished-import": "error",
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
    ...developmentSource,
    languageOptions: typeInformation,
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: {
      "@typescript-eslint/no-floating-promises": [
        "error",
        {
          // The test runners wait for these calls.
          allowForKnownSafeCalls: [
            { from: "package", package: "tap", name: "test" },
            { from: "package", package: "@tapjs/test", name: "test" },
            { from: "package", package: "node:test", name: "test" }
          ]
        }
      ],
      "@typescript-eslint/no-misused-promises": "error"
    }
  },
  {
    files: ["examples/**/*.js"],
    rules: {
      // The shutdown handlers are async event listeners.
      "@typescript-eslint/no-misused-promises": [
        "error",
        { checksVoidReturn: { arguments: false } }
      ]
    }
  },
  ...declaredImports,
  ...packageBoundaries,
  {
    ...packageSource,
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
      "jsdoc/check-param-names": "error",
      "jsdoc/no-undefined-types": "error",
      "jsdoc/require-param": ["error", { checkConstructors: false }],
      "jsdoc/require-returns": ["error", { checkConstructors: false }]
    }
  }
];

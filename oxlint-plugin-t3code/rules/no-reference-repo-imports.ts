import { defineRule, type ESTree } from "@oxlint/plugins";

const referenceRepoPath = /(?:^|[/\\])\.repos(?:[/\\]|$)/u;

export default defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Keep vendored reference repositories out of first-party dependency graphs.",
    },
  },
  create(context) {
    const check = (source: ESTree.Node | null | undefined) => {
      const value =
        source?.type === "Literal"
          ? source.value
          : source?.type === "TemplateLiteral" && source.expressions.length === 0
            ? source.quasis[0]?.value.cooked
            : undefined;
      if (source && typeof value === "string" && referenceRepoPath.test(value)) {
        context.report({
          node: source,
          message:
            "Use the installed package instead. .repos contains reference source, and CI omits it.",
        });
      }
    };

    return {
      ImportDeclaration: (node) => check(node.source),
      ExportNamedDeclaration: (node) => check(node.source),
      ExportAllDeclaration: (node) => check(node.source),
      ImportExpression: (node) => check(node.source),
      TSImportType: (node) => check(node.source),
      TSExternalModuleReference: (node) => check(node.expression),
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "require") {
          check(node.arguments[0]);
        }
      },
    };
  },
});

// SPDX-FileCopyrightText: 2026 Tim Cutts <tim@thecutts.org>
//
// SPDX-License-Identifier: Apache-2.0

"use strict";

const fs = require("fs");
const path = require("path");
const yaml = require(require.resolve("js-yaml", {
  paths: [path.join(__dirname, "..", "lambda")]
}));

const templatePath = path.join(__dirname, "..", "infrastructure", "cfn-deployer", "skill-stack.yaml");
const expectedResource = "arn:aws:s3:::thecuttsweb/bin-collections-assets/*";
const forbiddenPrefixes = ["annual_videos/", "ojcpiano/", "tom_and_kate/"];
const writeDeleteActions = /^(s3:(Put|Delete|Abort|Restore|Replicate|Complete|Upload|Create|Copy|Restore))/i;

function intrinsicType(tag, kind, construct) {
  return new yaml.Type(tag, { kind, construct });
}

const cloudFormationSchema = yaml.DEFAULT_SCHEMA.extend([
  intrinsicType("!Ref", "scalar", value => ({ Ref: value })),
  intrinsicType("!Sub", "scalar", value => ({ Sub: value })),
  intrinsicType("!Sub", "sequence", value => ({ Sub: value })),
  intrinsicType("!If", "scalar", value => ({ If: value })),
  intrinsicType("!If", "sequence", value => ({ If: value })),
  intrinsicType("!Equals", "sequence", value => ({ Equals: value })),
  intrinsicType("!GetAtt", "scalar", value => ({ GetAtt: value }))
]);

function fail(environment, assertion) {
  throw new Error(`${environment}: ${assertion}`);
}

function evaluate(value, environment, conditions) {
  if (Array.isArray(value)) {
    return value
      .map(item => evaluate(item, environment, conditions))
      .filter(item => item !== undefined);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (Object.prototype.hasOwnProperty.call(value, "Ref")) {
    return value.Ref === "Environment" ? environment : value;
  }
  if (Object.prototype.hasOwnProperty.call(value, "Equals")) {
    const [left, right] = value.Equals;
    return evaluate(left, environment, conditions) === evaluate(right, environment, conditions);
  }
  if (Object.prototype.hasOwnProperty.call(value, "If")) {
    const [condition, whenTrue, whenFalse] = value.If;
    const selected = conditions[condition] === true ? whenTrue : whenFalse;
    if (selected && selected.Ref === "AWS::NoValue") {
      return undefined;
    }
    return evaluate(selected, environment, conditions);
  }
  const result = {};
  for (const [key, nestedValue] of Object.entries(value)) {
    const evaluated = evaluate(nestedValue, environment, conditions);
    if (evaluated !== undefined) {
      result[key] = evaluated;
    }
  }
  return result;
}

function getExecutionPolicy(template, environment) {
  const role = template.Resources && template.Resources.AlexaSkillIAMRole;
  const policies = role && role.Properties && role.Properties.Policies;
  if (!Array.isArray(policies)) {
    fail(environment, "AlexaSkillIAMRole execution policies are missing");
  }
  const policy = policies.find(item => item.PolicyName === "alexaSkillExecutionPolicy");
  if (!policy) {
    fail(environment, "alexaSkillExecutionPolicy is missing");
  }
  const conditions = {
    IsLive: evaluate(template.Conditions && template.Conditions.IsLive, environment, {})
  };
  return evaluate(policy.PolicyDocument, environment, conditions);
}

function assertSafeStatements(environment, statements) {
  for (const statement of statements) {
    const actions = Array.isArray(statement.Action) ? statement.Action : [statement.Action];
    const resources = Array.isArray(statement.Resource) ? statement.Resource : [statement.Resource];
    for (const action of actions) {
      if (action === "s3:ListBucket" || action === "s3:*" || writeDeleteActions.test(action)) {
        fail(environment, `forbidden S3 action ${action}`);
      }
      if (action && action.startsWith("s3:") && action !== "s3:GetObject") {
        fail(environment, `unexpected S3 action ${action}`);
      }
    }
    for (const resource of resources) {
      if (resource === "arn:aws:s3:::thecuttsweb" || resource === "arn:aws:s3:::thecuttsweb/*") {
        fail(environment, `bucket-root resource is forbidden: ${resource}`);
      }
      if (typeof resource === "string" && resource.includes("bin-collections/*")) {
        fail(environment, "literal bin-collections/* is forbidden");
      }
      for (const prefix of forbiddenPrefixes) {
        if (typeof resource === "string" && resource.includes(prefix)) {
          fail(environment, `unrelated prefix ${prefix} is forbidden`);
        }
      }
    }
  }
}

function validateEnvironment(template, environment) {
  const policyDocument = getExecutionPolicy(template, environment);
  const statements = policyDocument.Statement;
  if (!Array.isArray(statements)) {
    fail(environment, "policy statement list is missing");
  }
  const s3Statements = statements.filter(statement => {
    const actions = Array.isArray(statement.Action) ? statement.Action : [statement.Action];
    return actions.some(action => typeof action === "string" && action.startsWith("s3:"));
  });
  assertSafeStatements(environment, s3Statements);
  if (environment === "live") {
    if (s3Statements.length !== 1) {
      fail(environment, `expected exactly one S3 statement, found ${s3Statements.length}`);
    }
    const [statement] = s3Statements;
    if (statement.Effect !== "Allow") {
      fail(environment, "S3 statement must Allow");
    }
    if (JSON.stringify(statement.Action) !== JSON.stringify(["s3:GetObject"])) {
      fail(environment, "S3 action must be exactly s3:GetObject");
    }
    if (statement.Resource !== expectedResource) {
      fail(environment, `S3 resource must be exactly ${expectedResource}`);
    }
  } else if (s3Statements.length !== 0) {
    fail(environment, `expected zero S3 statements, found ${s3Statements.length}`);
  }
}

try {
  const template = yaml.load(fs.readFileSync(templatePath, "utf8"), { schema: cloudFormationSchema });
  for (const environment of ["live", "development", "production"]) {
    validateEnvironment(template, environment);
  }
  process.stdout.write("S3 policy validation passed for live, development, and production.\n");
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}

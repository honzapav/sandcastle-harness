import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { createAnonymousDockerConfig, dockerBuildArgs, dockerBuildEnv, hostPreStartFailure, tailLines } from "./host.mts";

test("docker build args carry the tag, the uid/gid build args, the dockerfile and the context", () => {
  assert.deepEqual(
    dockerBuildArgs({ image: "sandcastle:portuni", dockerfile: ".sandcastle/Dockerfile", context: ".sandcastle", uid: 501, gid: 20 }),
    ["build", "-t", "sandcastle:portuni", "--build-arg", "AGENT_UID=501", "--build-arg", "AGENT_GID=20", "-f", resolve(".sandcastle/Dockerfile"), resolve(".sandcastle")],
  );
});

test("docker build args omit the uid/gid flags where the platform has none", () => {
  assert.deepEqual(dockerBuildArgs({ image: "img", dockerfile: "D", context: "." }), ["build", "-t", "img", "-f", resolve("D"), resolve(".")]);
});

test("the build environment points DOCKER_CONFIG at the given directory and keeps the rest", () => {
  const env = dockerBuildEnv({ PATH: "/usr/bin", DOCKER_CONFIG: "/home/me/.docker" }, "/tmp/anon");
  assert.equal(env.DOCKER_CONFIG, "/tmp/anon");
  assert.equal(env.PATH, "/usr/bin");
});

test("the anonymous docker config has no credential helper", () => {
  const dir = createAnonymousDockerConfig();
  // No credsStore/credHelpers key: docker then never asks the Keychain.
  assert.deepEqual(JSON.parse(readFileSync(join(dir, "config.json"), "utf8")), { auths: {} });
});

test("tailLines keeps the last lines and drops the trailing blank ones", () => {
  assert.deepEqual(tailLines("a\nb\nc\n\n", 2), ["b", "c"]);
  assert.deepEqual(tailLines("only\n", 5), ["only"]);
  assert.deepEqual(tailLines("", 5), []);
});

test("a failed hostPreStart command reports the exit code and the tail of its output", () => {
  const message = hostPreStartFailure("supabase start", 1, "starting...\nfailed to connect to docker\n", 10);
  assert.match(message, /hostPreStart command failed \(exit 1\): supabase start/);
  assert.match(message, /\| failed to connect to docker/);
});

test("a killed hostPreStart command says so, and silence says where the output went", () => {
  const message = hostPreStartFailure("supabase db reset >/dev/null", null, "");
  assert.match(message, /killed by a signal/);
  assert.match(message, /no output/);
});

import type { Server } from "node:http";
import type { Server as NetServer } from "node:net";

export interface Refusal {
  time: string;
  host: string;
  port: number;
  method: string | undefined;
}

export function hostAllowed(host: string, allow: readonly string[]): boolean;
export function parseAuthority(authority: string): { host: string; port: number } | undefined;
export function createEgressProxy(options: {
  allow: readonly string[];
  log: (refusal: Refusal) => void;
  tunnelPorts?: readonly number[];
}): Server;
export function createHostForwarder(options: { host: string; port: number }): NetServer;

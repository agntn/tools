import { AsyncLocalStorage } from "node:async_hooks";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

import {
  ProtocolError,
  ProtocolErrorCode,
  type ServerExtension,
} from "@modelcontextprotocol/server";
import {
  RESOURCES_DIRECTORY_READ_METHOD,
  SKILLS_GET_METHOD,
  SkillsExtension,
} from "@modelcontextprotocol/server/ext/skills";
import { nodeSkillFiles } from "@modelcontextprotocol/server/ext/skills/node";

async function skillsRoot(packageDir: string) {
  if (!isAbsolute(packageDir)) throw new TypeError("The package directory must be absolute");
  const root = join(await realpath(packageDir), "skills");
  const entry = await lstat(root).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!entry) return undefined;
  if (!entry.isDirectory()) {
    throw new TypeError("skills must be a directory, not a file or symlink");
  }
  return root;
}

async function checkPath(root: string, relative: string) {
  const path = join(root, relative);
  if ((await realpath(path)) !== path) throw new Error("Symlink in skill path");
}

function skillUri(value: unknown) {
  if (typeof value !== "string") return undefined;
  const url = URL.parse(value);
  if (url?.protocol !== "skill:") return undefined;
  if (url.href !== value) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Use the URI in the skill manifest");
  }
  return value;
}

function checkListing(resources: readonly unknown[], manifests: ReadonlySet<string>) {
  const remaining = new Set(manifests);
  for (const resource of resources) {
    if (!resource || typeof resource !== "object" || !("uri" in resource)) continue;
    const uri = skillUri(resource.uri);
    if (uri && !remaining.delete(uri)) {
      throw new ProtocolError(ProtocolErrorCode.InternalError, "Conflicting skill resource", {
        uri,
      });
    }
  }
}

/**
 * Share one catalog across fresh MCP servers.
 *
 * @param packageDir - Absolute package directory containing `skills/`.
 * @param options - Page size for skill and directory listings.
 * @returns {Promise<readonly ServerExtension[]>} No extension for an empty or missing `skills/`.
 * @throws {TypeError} For invalid paths or duplicate names.
 * @throws {SkillCatalogError} For invalid or unreadable skills.
 */
export async function loadPackageSkills(
  packageDir: string,
  options: { readonly pageSize?: number } = {},
): Promise<readonly ServerExtension[]> {
  const root = await skillsRoot(packageDir);
  if (!root) return [];
  const files = nodeSkillFiles(root);
  /** A static resource can shadow the SDK's template and skip its digest check. */
  const reads = new AsyncLocalStorage<{ served: boolean }>();
  const catalog = await SkillsExtension.load(
    {
      async list(dir) {
        await checkPath(root, dir);
        return files.list(dir);
      },
      async read(path) {
        await checkPath(root, path);
        const bytes = await files.read(path);
        const read = reads.getStore();
        if (read) read.served = true;
        return bytes;
      },
    },
    { strict: true, pageSize: options.pageSize },
  );
  if (!catalog.entries.length) return [];
  const names = new Set<string>();
  const manifests = new Set<string>();
  for (const { frontmatter, uri } of catalog.entries) {
    if (names.has(frontmatter.name)) throw new TypeError(`Duplicate skill: ${frontmatter.name}`);
    names.add(frontmatter.name);
    manifests.add(uri);
  }

  return [
    {
      id: catalog.id,
      setup(ctx) {
        catalog.setup(ctx);
        ctx.use("resources/list", async (request, context, next) => {
          const result = await next(request, context);
          if (Array.isArray(result.resources)) checkListing(result.resources, manifests);
          return result;
        });
        for (const method of [SKILLS_GET_METHOD, RESOURCES_DIRECTORY_READ_METHOD]) {
          ctx.use(method, (request, context, next) => {
            skillUri(request.params?.uri);
            return next(request, context);
          });
        }
        ctx.use("resources/read", async (request, context, next) => {
          const uri = skillUri(request.params?.uri);
          if (!uri) return next(request, context);
          const read = { served: false };
          const result = await reads.run(read, next, request, context);
          if (!read.served) {
            throw new ProtocolError(ProtocolErrorCode.InternalError, "Conflicting skill resource", {
              uri,
            });
          }
          return result;
        });
      },
    },
  ];
}

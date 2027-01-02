#!/usr/bin/env bash
set -euo pipefail

bun run check:verification-prerequisites
bun run lint
bun run check:dependencies
bun run typecheck
bun run check:docs
bun run check:identity-docs
bun run check:service-exposure
bun run test:scripts
bun run test

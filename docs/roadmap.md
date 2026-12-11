# Roadmap and open work

[Documentation index](README.md)

This page lists open work, not release commitments. For implemented behavior, use the feature pages in the [index](README.md).

## Pending verification

- Live recovery drills, throughput benchmarks, and rollout readiness: see the [runbook](runbook.md#drills).
- Manual browser zoom: see [dashboard verification](dashboard.md#ideas-boundaries-and-open-work).

## Backlog ideas

- [Provider presets](sources.md) with signature timestamp tolerance.
- [Per-project roles](users.md).
- [Restoring archived data](archives.md) into D1.
- [Separate ingress deployment](architecture.md).
- Flush the tail of [request log](requests.md) aggregated counts when traffic stops, so an aggregated `count` is exact instead of a lower bound.

See the [product boundaries](product.md#ideas-boundaries-and-open-work) for what is out of scope.

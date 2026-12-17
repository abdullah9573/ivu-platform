# Local development only (ADR-009). PostgreSQL pinned to the newest major that
# Aurora PostgreSQL supports (18), with the extensions the database design needs
# (docs/architecture/02-database-design.md D1, D10): pgvector, pg_partman 5.2+
# and btree_gist (contrib, already in the base image).
#
# Extension versions follow the newest Aurora 18 release where the PGDG
# repository allows it: pgvector stays on the 0.8 line (Aurora 18.6 ships
# 0.8.2; PGDG offers 0.8.7 and 1.0.0, and pgvector 1.0 is not on Aurora yet).
# pg_partman: Aurora 18.6 ships 5.4.3; PGDG offers only 5.5.x, which keeps the
# 5.2+ API (UUIDv7 time encoder) the design relies on.
FROM postgres:18.7-trixie@sha256:768da55bc59463b98ff61568830df30af8bd092a37cd58b96de65ce3ceb8b2a1

ARG PGVECTOR_VERSION=0.8.7-2.pgdg13+1
ARG PG_PARTMAN_VERSION=5.5.1-1.pgdg13+1

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
        "postgresql-18-pgvector=${PGVECTOR_VERSION}" \
        "postgresql-18-partman=${PG_PARTMAN_VERSION}"; \
    apt-mark hold postgresql-18-pgvector postgresql-18-partman; \
    rm -rf /var/lib/apt/lists/*

# The entrypoint runs as root only to fix volume ownership; the Compose file
# starts the container as this user directly.
USER postgres

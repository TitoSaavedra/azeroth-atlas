# syntax=docker/dockerfile:1
# routerd (crates/routerd). Build context is the repository root: the Cargo workspace and its tracked Cargo.lock.
FROM rust:1.96.0-slim-trixie@sha256:c37af730be4fd8104cbf9aedbd6ab259e51ca2d5437817a0f8680edf66ac6c28 AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY crates/ crates/
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/target \
    cargo build --release --locked -p routerd && cp target/release/routerd /routerd

FROM debian:trixie-20261123-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS runtime
RUN useradd --system --uid 10001 router
COPY --from=build /routerd /usr/local/bin/routerd
USER router
EXPOSE 3103
HEALTHCHECK --interval=5s --timeout=3s --retries=20 --start-period=20s CMD ["routerd", "health"]
ENTRYPOINT ["routerd"]
CMD ["serve"]

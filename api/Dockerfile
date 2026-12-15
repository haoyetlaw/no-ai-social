FROM rust:1-slim-bookworm AS build
WORKDIR /src
# Build dependencies first so code changes rebuild quickly.
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo 'fn main() {}' > src/main.rs && cargo build --release --locked && rm -rf src
COPY migrations ./migrations
COPY src ./src
RUN touch src/main.rs && cargo build --release --locked

FROM debian:bookworm-slim
RUN useradd --system --uid 10001 --no-create-home app
COPY --from=build /src/target/release/api /usr/local/bin/api
USER app
EXPOSE 8000 9100
HEALTHCHECK --interval=10s --timeout=4s --start-period=20s --retries=5 CMD ["api", "healthcheck"]
CMD ["api"]

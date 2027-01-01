FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src src
COPY web web
RUN cargo build --release --locked
FROM debian:bookworm-slim
COPY --from=build /src/target/release/promlite /usr/local/bin/
ENTRYPOINT ["promlite"]

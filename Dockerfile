FROM rust:1-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src src
COPY web web
RUN cargo build --release --locked
FROM debian:bookworm-slim
COPY --from=build /src/target/release/promlite /usr/local/bin/
COPY deploy/standalone-config.yaml /etc/promlite.yaml
COPY deploy/grafana/dashboards /etc/dashboards
EXPOSE 9090
ENTRYPOINT ["promlite"]
CMD ["serve", "/etc/promlite.yaml"]

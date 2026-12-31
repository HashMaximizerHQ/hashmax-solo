# Bitcoin Knots Cash (XBTC) full node — built from source (branch xbtc-mainnet).
# https://gitlab.com/bitcoinknotscash-group/BitcoinKnotsCash-project
# Built by CI for linux/arm64 (Umbrel on Raspberry Pi). CMake / Bitcoin Core v29 style.
FROM debian:bookworm-slim AS build
ARG XBTC_REF=xbtc-mainnet
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      git ca-certificates build-essential cmake pkgconf python3 \
      libevent-dev libboost-dev libsqlite3-dev libzmq3-dev \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /src
RUN git clone --depth 1 -b "${XBTC_REF}" \
      https://gitlab.com/bitcoinknotscash-group/BitcoinKnotsCash-project.git .
RUN cmake -B build \
      -DCMAKE_BUILD_TYPE=Release \
      -DBUILD_GUI=OFF -DBUILD_TESTS=OFF -DBUILD_BENCH=OFF \
      -DBUILD_DAEMON=ON -DBUILD_CLI=ON -DBUILD_TX=OFF -DBUILD_UTIL=OFF \
      -DENABLE_WALLET=ON -DWITH_ZMQ=ON -DWITH_SQLITE=ON \
 && cmake --build build -j"$(nproc)" --target bitcoind bitcoin-cli \
 && strip build/bin/bitcoind build/bin/bitcoin-cli

FROM debian:bookworm-slim AS runtime
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      libevent-2.1-7 libevent-pthreads-2.1-7 libsqlite3-0 libzmq5 \
 && rm -rf /var/lib/apt/lists/* \
 && useradd -r -m -d /data -s /usr/sbin/nologin xbtc
COPY --from=build /src/build/bin/bitcoind    /usr/local/bin/xbtcd
COPY --from=build /src/build/bin/bitcoin-cli /usr/local/bin/xbtc-cli
COPY entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh
USER xbtc
EXPOSE 8555 8556
VOLUME ["/data"]
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]

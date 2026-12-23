FROM alpine:3.24.4 AS build

RUN apk add --no-cache build-base perl linux-headers
ADD --checksum=sha256:cb6a1080edd2f71fd0cf785d57df479fe67998aa166151f407cb50e50db8fc62 https://github.com/openssl/openssl/releases/download/openssl-4.1.1/openssl-4.1.1.tar.gz /tmp/openssl.tar.gz
RUN tar -xzf /tmp/openssl.tar.gz -C /tmp \
    && cd /tmp/openssl-4.1.1 \
    && ./Configure --prefix=/opt/openssl no-shared no-tests \
    && make -j2 \
    && make install_sw install_ssldirs

FROM alpine:3.24.4
RUN apk add --no-cache su-exec
COPY --from=build /opt/openssl /opt/openssl
COPY containers/dev-certificates/start.sh containers/dev-certificates/generate.sh /app/
RUN sed -i 's/\r$//' /app/start.sh /app/generate.sh
ENTRYPOINT ["/bin/sh", "/app/start.sh"]

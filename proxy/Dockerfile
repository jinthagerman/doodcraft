# Velocity with doodcraft's plugin. Players from the internet connect to this, so it holds nothing else.
ARG JAVA=ghcr.io/pelican-eggs/yolks:java_25
# The plugin is the same for every kind of processor, so it is only built once.
FROM --platform=$BUILDPLATFORM $JAVA AS build
USER root
WORKDIR /velocity
ENV VELOCITY=velocity-4.4.1-1.jar SHA256=b42e65870c967e066c4ec464fcebfa115658facb676e0cce6077116b094e0b78
RUN curl -fsSL -A doodcraft/0.1 -o velocity.jar "https://fill-data.papermc.io/v1/objects/$SHA256/$VELOCITY" && \
    echo "$SHA256  velocity.jar" | sha256sum -c -
COPY DoodcraftPlugin.java velocity-plugin.json /src/
RUN mkdir plugins && \
    javac -proc:none -cp velocity.jar -d /out /src/DoodcraftPlugin.java && \
    jar cf plugins/doodcraft.jar -C /out . -C /src velocity-plugin.json
COPY velocity.toml NOTICE LICENSE-VELOCITY ./

FROM $JAVA
COPY --from=build --chown=1001:1001 /velocity /velocity
WORKDIR /velocity
USER 1001:1001
EXPOSE 25565
HEALTHCHECK --interval=30s --start-period=60s CMD ["bash", "-c", "</dev/tcp/127.0.0.1/25565"]
# The settings: DOODCRAFT_URL, PROXY_TOKEN and VELOCITY_FORWARDING_SECRET. /config/proxy.env is written by nas/setup.sh.
ENTRYPOINT ["sh", "-c", "if [ -f /config/proxy.env ]; then set -a; . /config/proxy.env; set +a; fi; exec java -Xms64M -Xmx256M -jar velocity.jar"]
CMD []

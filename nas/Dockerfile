# Prepares the NAS: Pelican's own image, plus doodcraft's setup and what the game hosts need. Runs once each time the project starts.
FROM ghcr.io/pelican/panel:v1.0.0
USER root
COPY nas/setup.sh nas/pelican.php nas/modpack-egg.yaml nas/move-egg.yaml nas/php-small.conf /setup/
COPY game-host /game-host
COPY nas/NOTICE /setup/
HEALTHCHECK NONE
ENTRYPOINT ["/bin/ash", "/setup/setup.sh"]
CMD []

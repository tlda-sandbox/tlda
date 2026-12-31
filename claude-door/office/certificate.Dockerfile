FROM goacme/lego:v4.25.2
USER root
RUN mkdir -p /certificates && chown 1000:1000 /certificates
USER 1000:1000

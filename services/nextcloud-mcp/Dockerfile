FROM node:26-alpine

RUN npm install --global --ignore-scripts --no-audit --no-fund \
    @ni-c/caldav-mcp@0.2.1 mcp-proxy@6.7.19
COPY --chmod=755 entrypoint.sh /usr/local/bin/entrypoint
USER node
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/entrypoint"]
CMD ["mcp-proxy", "--server", "stream", "--port", "8080", "--", "caldav-mcp"]

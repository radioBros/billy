# Billy web runtime — nginx serving the locally-built SPA/PWA, as a non-root user.
#
# No app code in the image: apps/web/dist, deploy/nginx.conf and deploy/config.js
# are bind-mounted by docker-compose.yml. This only makes the stock nginx image
# run unprivileged, the same way nginxinc/nginx-unprivileged does (that image
# lags the security patch releases, so it is not used directly):
#   - no `user` directive, pid file and temp paths in /tmp,
#   - listens on 8080 (deploy/nginx.conf), a port a non-root process may bind,
#   - runs as the image's `nginx` user (uid 101).
FROM nginx:1.30.9-alpine

RUN sed -i '/^user /d' /etc/nginx/nginx.conf \
 && sed -i 's,^pid .*,pid /tmp/nginx.pid;,' /etc/nginx/nginx.conf \
 && sed -i '/^http {/a \    client_body_temp_path /tmp/client_temp;\n    proxy_temp_path /tmp/proxy_temp;\n    fastcgi_temp_path /tmp/fastcgi_temp;\n    uwsgi_temp_path /tmp/uwsgi_temp;\n    scgi_temp_path /tmp/scgi_temp;' /etc/nginx/nginx.conf \
 && rm -f /etc/nginx/conf.d/default.conf \
 && chown -R nginx:nginx /var/cache/nginx

USER nginx
EXPOSE 8080

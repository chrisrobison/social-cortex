# Serving Social Cortex

The app is static files plus three PHP scripts in `api/`. There is no build step.

Browsers only allow the camera and microphone on `http://localhost` or over
**HTTPS**, so a remote host needs a certificate.

## Local (macOS)

Requires PHP (`brew install php`). Apache ships with macOS.

```bash
deploy/install-local.sh
```

This serves http://localhost:8080 from the checkout, on loopback only, and
starts again at login. It runs its own Apache and PHP-FPM as your user, so it
needs no `sudo` and leaves the system Apache alone.

| Task | Command |
| --- | --- |
| Restart, or apply a config change | `deploy/install-local.sh` |
| Use another port | `PORT=8090 deploy/install-local.sh` |
| Stop and remove | `deploy/install-local.sh uninstall` |
| Logs | `~/.local/share/social-cortex/*.log` |

Run the script again if you move the checkout. Saved UI settings belong to the
address, so changing the port starts with defaults.

For a quick throwaway server, `php -S localhost:8080` also works, but it applies
none of the access rules.

## Remote host (Linux)

Commands are for Debian or Ubuntu. Replace `cortex.example.com` everywhere, and
point its DNS record at the host first.

### 1. Code and keys

```bash
sudo git clone https://github.com/chrisrobison/social-cortex.git /var/www/cortex
sudo apt install php-fpm php-curl certbot
```

Use your own clone URL and credentials if the repository is private.

API keys are optional. To use them:

```bash
cd /var/www/cortex/api
sudo cp config.php.example config.php
sudo chown root:www-data config.php
sudo chmod 640 config.php
sudoedit config.php
```

Put the keys in this file. PHP-FPM does not pass server environment variables to
scripts by default.

### 2. Certificate

Get it before enabling the site, while port 80 is free:

```bash
sudo certbot certonly --standalone -d cortex.example.com
```

If a web server is already running on port 80, use `certbot --apache` or
`certbot --nginx` with `certonly` instead. A standalone certificate also renews
over port 80, so switch renewal to the same plugin once the site is up:

```bash
sudo certbot certonly --apache -d cortex.example.com --force-renewal   # or --nginx
```

### 3a. Apache

```bash
sudo apt install apache2 apache2-utils
sudo a2enmod ssl headers proxy_fcgi
sudo htpasswd -c /etc/apache2/cortex.htpasswd yourname
sudo cp /var/www/cortex/deploy/apache-remote.conf /etc/apache2/sites-available/cortex.conf
sudoedit /etc/apache2/sites-available/cortex.conf
sudo a2ensite cortex
sudo apachectl configtest && sudo systemctl reload apache2
```

### 3b. nginx

```bash
sudo apt install nginx apache2-utils
sudo htpasswd -c /etc/nginx/cortex.htpasswd yourname
sudo cp /var/www/cortex/deploy/nginx-remote.conf /etc/nginx/sites-available/cortex
sudoedit /etc/nginx/sites-available/cortex
sudo ln -s ../sites-available/cortex /etc/nginx/sites-enabled/cortex
sudo nginx -t && sudo systemctl reload nginx
```

Check the PHP-FPM socket path in the config (`ls /run/php/`); it may include the
PHP version, for example `php8.3-fpm.sock`.

### 4. Verify

```bash
B=https://cortex.example.com
curl -s -o /dev/null -w '%{http_code}\n' $B/                              # 401 without a password
curl -s -o /dev/null -w '%{http_code}\n' -u yourname $B/                  # 200
curl -s -o /dev/null -w '%{http_code}\n' -u yourname $B/api/config.php    # 403 or 404
curl -s -o /dev/null -w '%{http_code}\n' -u yourname $B/.git/config       # 403 or 404
curl -s -o /dev/null -w '%{http_code}\n' -u yourname $B/api/llm-proxy.php # 405 (PHP is running)
```

### Update

```bash
cd /var/www/cortex && sudo git pull
```

## Things to know

- Keep the password. Anyone who can reach the API scripts can spend your API
  credits.
- Serve the app from the root of its host name. The access rules assume it.
- The browser loads models from jsdelivr and Hugging Face, so it needs internet
  access.
- The "Local OpenAI / LM Studio" option points at `localhost`, which means the
  visitor's computer, not the server. Over HTTPS the browser or LM Studio may
  block it.

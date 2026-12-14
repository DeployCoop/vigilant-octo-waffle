#!/usr/bin/env python3
"""Emit SQL to set the Harbor admin password hash.

Password source, in order:
  1. HARBOR_ADMIN_PASSWORD environment variable (no arguments)
  2. argv[1] (salt generated)
  3. argv[1] + argv[2] salt (explicit, for reproducibility/tests)

Fails if no password is available. There is no hardcoded fallback
password. Output is a single SQL statement on stdout; the salt is
validated alphanumeric and the hash is hex, so the statement needs
no further escaping. Pipe it to psql on stdin, never through a
shell command string.
"""

import os
import re
import secrets
import string
import sys
from hashlib import pbkdf2_hmac

ALPHABET = string.ascii_letters + string.digits
SALT_RE = re.compile(r"^[A-Za-z0-9]{1,64}$")


def generate_salt(length=31):
    return "".join(secrets.choice(ALPHABET) for _ in range(length))


def main(argv):
    if len(argv) == 1:
        password = os.environ.get("HARBOR_ADMIN_PASSWORD", "")
        if not password:
            print(
                "Error: HARBOR_ADMIN_PASSWORD is not set and no password "
                "argument was given; refusing to use any fallback.",
                file=sys.stderr,
            )
            return 1
        salt = generate_salt()
    elif len(argv) == 2:
        password = argv[1]
        salt = generate_salt()
    elif len(argv) == 3:
        password = argv[1]
        salt = argv[2]
    else:
        print(f"Usage: {argv[0]} [password [salt]]", file=sys.stderr)
        return 1

    if not password:
        print("Error: password is empty.", file=sys.stderr)
        return 1
    if not SALT_RE.match(salt):
        print("Error: salt must be 1-64 alphanumeric characters.", file=sys.stderr)
        return 1

    # Harbor stores pbkdf2_hmac(sha256, password, salt, 4096, dklen=16)
    # hex-encoded, with password_version 'sha256'.
    digest = pbkdf2_hmac(
        "sha256", password.encode(), salt.encode(), 4096, dklen=16
    ).hex()
    print(
        "update harbor_user set "
        f"salt='{salt}', password='{digest}', password_version='sha256' "
        "where username='admin';"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))

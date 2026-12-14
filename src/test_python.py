#!/usr/bin/env python
import os
import tempfile
import subprocess
from dotenv import dotenv_values
from pathlib import Path

def method1():
    with tempfile.TemporaryDirectory() as tmpdirname:
        print('created temporary directory', tmpdirname)

    # convert my bash env vars to python
    with tempfile.NamedTemporaryFile() as fp:
        # No shell: argv list, stdout redirected to the temp file.
        # printenv.sh prints only allowlisted non-secret keys.
        myCompletedProcess = subprocess.run(
            ['bash', 'src/printenv.sh'], stdout=fp, check=False)
        fp.seek(0)
        #print(fp.read())
        config = {
            **dotenv_values(fp.name),  # load sensitive variables
            **os.environ,  # override loaded values with environment variables
        }
        fp.close()

    print('method1')
    #    print(config)
    print(config.get('GOPATH', ''))
    print("THIS_NAMESPACE =", config.get('THIS_NAMESPACE', ''))
    print("THIS_NAMESPACE =", config.get('THIS_NAMESPACE', ''))
    print("THIS_DOMAIN =", config.get('THIS_DOMAIN', ''))
    print("THIS_NAMESPACE =", config.get('THIS_NAMESPACE', ''))
    print("THIS_SECRETS =", config.get('THIS_SECRETS', ''))
    print("KEY_FILE =", config.get('KEY_FILE', ''))
    print("SECRET_FILE =", config.get('SECRET_FILE', ''))
    print("THIS_ENABLE_PLAIN_SECRETS_FILE =", config.get('THIS_ENABLE_PLAIN_SECRETS_FILE', ''))
    print("THIS_OUT_SMTP_EMAIL =", config.get('THIS_OUT_SMTP_EMAIL', ''))
def method2():
    config = {
        **dotenv_values('.env'),  # load sensitive variables
        **os.environ,  # override loaded values with environment variables
    }
    print('method2')
    #print(config)
    print(config.get('GOPATH', ''))
    print("THIS_NAMESPACE =", config.get('THIS_NAMESPACE', ''))
    print("THIS_NAMESPACE =", config.get('THIS_NAMESPACE', ''))
    print("THIS_DOMAIN =", config.get('THIS_DOMAIN', ''))
    print("THIS_NAMESPACE =", config.get('THIS_NAMESPACE', ''))
    print("THIS_SECRETS =", config.get('THIS_SECRETS', ''))
    print("KEY_FILE =", config.get('KEY_FILE', ''))
    print("SECRET_FILE =", config.get('SECRET_FILE', ''))
    print("THIS_ENABLE_PLAIN_SECRETS_FILE =", config.get('THIS_ENABLE_PLAIN_SECRETS_FILE', ''))
    print("THIS_OUT_SMTP_EMAIL =", config.get('THIS_OUT_SMTP_EMAIL', ''))
    warning11='WARN here we ignore the default values'
    print(warning11)
method1()
method2()

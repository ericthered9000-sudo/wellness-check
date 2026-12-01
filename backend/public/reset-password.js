/* HomeBeacon reset-password page logic (bob-hb-pwreset-001). External file so
   helmet's default CSP (script-src 'self') allows it. */
(function () {
  'use strict';

  var tokenInput = document.getElementById('token');
  var passwordInput = document.getElementById('password');
  var confirmInput = document.getElementById('confirm');
  var submitButton = document.getElementById('submit');
  var messageEl = document.getElementById('message');
  var form = document.getElementById('reset-form');

  // Prefill from the emailed link (?token=...) so senior users just pick a password.
  var params = new URLSearchParams(window.location.search);
  var linkToken = params.get('token');
  if (linkToken) {
    tokenInput.value = linkToken;
  }

  // Same policy as the app's registration screen (12+ chars, 4 classes).
  function validatePassword(p) {
    if (p.length < 12) return 'Password must be at least 12 characters';
    if (!/[A-Z]/.test(p)) return 'Password must contain at least one uppercase letter';
    if (!/[a-z]/.test(p)) return 'Password must contain at least one lowercase letter';
    if (!/[0-9]/.test(p)) return 'Password must contain at least one number';
    if (!/[^A-Za-z0-9]/.test(p)) return 'Password must contain at least one special character';
    return null;
  }

  function setMessage(text, kind) {
    messageEl.textContent = text;
    messageEl.className = 'message' + (kind ? ' ' + kind : '');
  }

  form.addEventListener('submit', function (event) {
    event.preventDefault();
    setMessage('', '');

    var token = tokenInput.value.trim();
    if (!token) {
      setMessage('Please paste the reset code from your email.', 'error');
      return;
    }

    var policyError = validatePassword(passwordInput.value);
    if (policyError) {
      setMessage(policyError, 'error');
      return;
    }
    if (passwordInput.value !== confirmInput.value) {
      setMessage('Passwords do not match.', 'error');
      return;
    }

    submitButton.disabled = true;
    submitButton.textContent = 'Setting new password...';

    fetch('/api/v1/auth/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: token, new_password: passwordInput.value })
    })
      .then(function (res) { return res.json().catch(function () { return {}; }); })
      .then(function (data) {
        if (data && data.success) {
          tokenInput.value = '';
          passwordInput.value = '';
          confirmInput.value = '';
          form.querySelectorAll('.field').forEach(function (f) { f.hidden = true; });
          submitButton.hidden = true;
          setMessage('Password updated. Sign in with your new password.', 'ok');
        } else {
          setMessage((data && data.error) || 'Password reset failed. Please request a new reset link.', 'error');
          submitButton.disabled = false;
          submitButton.textContent = 'Set new password';
        }
      })
      .catch(function () {
        setMessage('Network error. Please try again.', 'error');
        submitButton.disabled = false;
        submitButton.textContent = 'Set new password';
      });
  });
})();

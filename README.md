# Serwer zgłoszeń

Przechowuje zgłoszenia kierowców (wypadek, kontrola, roboty itd.) i oddaje je innym w pobliżu. Tabele i sól tworzą się same przy pierwszym zapytaniu.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/GTAVIGPSMAP/GTA-VI-GPA/tree/main/worker/zgloszenia)

Po instalacji otwórz adres workera. Napis „Serwer zgłoszeń działa” oznacza, że adres można wpisać w `config.js` jako `services.reports`.

Co zapisuje: rodzaj, miejsce i kierunek zgłoszenia, skrót identyfikatora urządzenia (jeden głos na osobę) i na godzinę skrót adresu IP (ochrona przed spamem). Zgłoszenia znikają dobę po wygaśnięciu.

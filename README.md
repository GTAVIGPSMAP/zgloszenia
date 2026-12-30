# Serwer zgłoszeń

Przechowuje zgłoszenia kierowców (wypadek, kontrola, roboty itd.) i oddaje je innym w pobliżu. Tabele i sól tworzą się same przy pierwszym zapytaniu.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/GTAVIGPSMAP/GTA-VI-GPA/tree/main/worker/zgloszenia)

Po instalacji otwórz adres workera. Napis „Serwer zgłoszeń działa” oznacza, że adres można wpisać w `config.js` jako `services.reports`.

## Moderacja

Panel jest pod adresem `/admin`. Działa dopiero po dodaniu w Cloudflare sekretu `ADMIN_KEY` (Settings → Variables and Secrets, typ Secret, co najmniej 12 znaków). Pozwala usunąć zgłoszenie i zablokować autora.

Serwer sam:
- skraca życie niepotwierdzonych robót, dziur i zamknięć,
- ukrywa zgłoszenie po dwóch odrzuceniach, gdy przeważają nad potwierdzeniami,
- wstrzymuje urządzenie po trzech odrzuconych zgłoszeniach, jeśli jest ich więcej niż potwierdzonych (pamięta 90 dni),
- liczy jeden głos z urządzenia i jeden z sieci,
- odrzuca zgłoszenia z miejsc zbyt odległych, by zdążyć dojechać.

## Przejazd na żywo

Kierowca może wysłać link do swojego przejazdu. Serwer trzyma tylko ostatnie położenie, nazwę celu i godzinę przyjazdu. Czyści je po dojechaniu albo zakończeniu, a wpis bez zmian przez 3 godziny przestaje być widoczny i jest usuwany przy następnym udostępnieniu. Najdłużej 12 godzin.

## Ceny paliw

`GET /paliwo` oddaje ustawowe ceny maksymalne z komunikatów Ministerstwa Energii (gov.pl, CC BY-SA 4.0), sprawdzane co 2 godziny.

## Zdjęcia z ulicy

Działają po dodaniu sekretu `MAPILLARY` z kluczem ze strony https://www.mapillary.com/dashboard/developers (Client Token). Serwer dostaje współrzędne celu zaokrąglone do ok. 10 m i ich nie zapisuje.

## Dane

Rodzaj, miejsce i kierunek zgłoszenia, skrót identyfikatora urządzenia, skróty adresu IP (na godzinę do limitu, osobny przy zgłoszeniu do liczenia głosów). Zgłoszenia i głosy są usuwane dobę po wygaśnięciu, przy następnym nowym zgłoszeniu.

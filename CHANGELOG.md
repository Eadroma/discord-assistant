# Journal des modifications

Ce qui change à l’usage du bot, au format [Keep a Changelog](https://keepachangelog.com/fr/1.1.0/). Une Action ajoute la phrase « ## Changelog » de chaque PR fusionnée : ne modifiez pas ce fichier dans une PR.

## [Non publié]

### Ajouté

- Aucun changement visible. Closes #86 ([#89](https://github.com/Eadroma/discord-assistant/pull/89))
- Les alertes CI et PR tiennent dans un seul encadré par jour, avec des boutons pour changer de page ; seul le passage de main au rouge envoie un message séparé. Avant la mise à jour, donner au bot le droit « Intégrer des liens » sur le salon. Closes #87 ([#93](https://github.com/Eadroma/discord-assistant/pull/93))
- Un échec de CI sur main est signalé pour chaque workflow, même si un autre workflow du même dépôt est déjà en échec. La notification nomme le workflow. Closes #94 ([#95](https://github.com/Eadroma/discord-assistant/pull/95))
- Un commit qui casse plusieurs workflows d'un dépôt ne donne plus qu'une notification, qui les nomme. Closes #96 ([#99](https://github.com/Eadroma/discord-assistant/pull/99))

### Modifié

- Le fichier CHANGELOG.md liste maintenant ce qui change à l'usage du bot. Il se remplit tout seul après chaque fusion, avec la phrase écrite dans la PR. ([#88](https://github.com/Eadroma/discord-assistant/pull/88))

### Corrigé

- Aucun changement visible Closes #90 ([#97](https://github.com/Eadroma/discord-assistant/pull/97))

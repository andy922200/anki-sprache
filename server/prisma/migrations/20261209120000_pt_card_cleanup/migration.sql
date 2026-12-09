-- Cleanup of the Portuguese cards after the switch to European Portuguese.
--
-- 1. Three Brazilian cards are removed (their translations, examples, learning state and review
--    log go with them, by cascade). ônibus (kept: autocarro) and ruim (kept: mau) duplicated a
--    European card already in the deck, so each is only removed while that card exists.
--    banheiro has no European counterpart in the deck and is removed outright.
-- 2. IPA that did not match the European pronunciation is replaced by the Portugal
--    transcription of the Wiktionary entry (pt-IPA). Each row only applies while the card still has
--    the old value, so a transcription edited by hand since is left alone.
-- 3. IPA notation is unified for every Portuguese card: ˈ as the stress mark (not ' ), no syllable
--    dots, plain l (not the dark ɫ), and no tie bar.
-- 4. Chinese translations lose pinyin and English notes, and use full-width punctuation;
--    autocarro reads 公車, the word used in Taiwan.
-- 5. Three example sentences on other cards used Brazilian words (ônibus, banheiro) and now use the
--    European ones. Their translations still fit, and any stored audio is cleared so the new
--    text is spoken the next time it is played.
--
-- Idempotent: every statement matches on the old value, so running it again changes nothing.

DELETE FROM "VocabularyCard" c
WHERE c."languageCode" = 'pt'
  AND c.lemma = 'ônibus'
  AND EXISTS (
    SELECT 1 FROM "VocabularyCard" k WHERE k."languageCode" = 'pt' AND k.lemma = 'autocarro'
  );

DELETE FROM "VocabularyCard" c
WHERE c."languageCode" = 'pt'
  AND c.lemma = 'ruim'
  AND EXISTS (
    SELECT 1 FROM "VocabularyCard" k WHERE k."languageCode" = 'pt' AND k.lemma = 'mau'
  );

DELETE FROM "VocabularyCard"
WHERE "languageCode" = 'pt'
  AND lemma = 'banheiro';

UPDATE "VocabularyCard" c
SET ipa = v."newIpa"
FROM (VALUES
  ('obrigado', 'ADJECTIVE', '/obɾiˈɡadu/', '/ɔbɾiˈɡadu/'),
  ('bom', 'ADJECTIVE', '/bɔ̃/', '/bõ/'),
  ('ter', 'VERB', '/tɛɾ/', '/teɾ/'),
  ('muito', 'ADVERB', '/''muɪ̯.tu/', '/ˈmũj̃tu/'),
  ('você', 'PRONOUN', '/voˈse/', '/vɔˈse/'),
  ('dia', 'NOUN', '/ˈdʒi.ɐ/', '/ˈdiɐ/'),
  ('gostar', 'VERB', '/ɡosˈtaɾ/', '/ɡuʃˈtaɾ/'),
  ('aqui', 'ADVERB', '/aˈki/', '/ɐˈki/'),
  ('nome', 'NOUN', '/ˈnɔmɨ/', '/ˈnomɨ/'),
  ('pai', 'NOUN', '/paɪ̯/', '/paj/'),
  ('ele', 'PRONOUN', '/ˈɛlɨ/', '/ˈelɨ/'),
  ('beber', 'VERB', '/bɨˈbɛɾ/', '/bɨˈbeɾ/'),
  ('por favor', 'INTERJECTION', '/puɾ faˈvoɾ/', '/puɾ fɐˈvoɾ/'),
  ('estudar', 'VERB', '/eʃtuˈdaɾ/', '/ɨʃtuˈdaɾ/'),
  ('café', 'NOUN', '/kaˈfɛ/', '/kɐˈfɛ/'),
  ('hoje', 'ADVERB', '/ˈoʒi/', '/ˈoʒɨ/'),
  ('número', 'NOUN', '/ˈnumeɾu/', '/ˈnumɨɾu/'),
  ('amanhã', 'ADVERB', '/ɐmɐˈɲɐ̃/', '/amɐˈɲɐ̃/'),
  ('dinheiro', 'NOUN', '/diˈɲeɪ̯ɾu/', '/diˈɲɐjɾu/'),
  ('chegar', 'VERB', '/ʃeˈɡaɾ/', '/ʃɨˈɡaɾ/'),
  ('depois', 'ADVERB', '/deˈpojʃ/', '/dɨˈpojʃ/'),
  ('semana', 'NOUN', '/seˈmɐnɐ/', '/sɨˈmɐnɐ/'),
  ('gente', 'NOUN', '/ˈʒẽtʃi/', '/ˈʒẽtɨ/'),
  ('precisar', 'VERB', '/pɾesiˈzaɾ/', '/pɾɨsiˈzaɾ/'),
  ('comida', 'NOUN', '/kuˈmiðɐ/', '/kuˈmidɐ/'),
  ('coisa', 'NOUN', '/ˈkoizɐ/', '/ˈkojzɐ/'),
  ('país', 'NOUN', '/paˈis/', '/pɐˈiʃ/'),
  ('escrever', 'VERB', '/esˈkɾevɛɾ/', '/ɨʃkɾɨˈveɾ/'),
  ('partir', 'VERB', '/paɾˈtiɾ/', '/pɐɾˈtiɾ/'),
  ('poder', 'VERB', '/poˈdeɾ/', '/puˈdeɾ/'),
  ('conhecer', 'VERB', '/koɲeˈseɾ/', '/kuɲɨˈseɾ/'),
  ('ontem', 'ADVERB', '/ˈõtẽj̃/', '/ˈõtɐ̃j̃/'),
  ('voltar', 'VERB', '/vuɫˈtaɾ/', '/volˈtaɾ/'),
  ('bebida', 'NOUN', '/beˈbi.dɐ/', '/bɨˈbidɐ/'),
  ('noite', 'NOUN', '/ˈnɔj.tʃi/', '/ˈnojtɨ/'),
  ('tarde', 'NOUN', '/ˈtaɾ.dʒi/', '/ˈtaɾdɨ/'),
  ('difícil', 'ADJECTIVE', '/dʒiˈfi.siw/', '/diˈfisil/'),
  ('procurar', 'VERB', '/pɾo.kuˈɾaɾ/', '/pɾɔkuˈɾaɾ/'),
  ('viajar', 'VERB', '/vi.aˈʒaɾ/', '/viɐˈʒaɾ/'),
  ('viagem', 'NOUN', '/viˈa.ʒẽj̃/', '/viˈaʒɐ̃j̃/'),
  ('ocupado', 'ADJECTIVE', '/o.kuˈpa.du/', '/ɔkuˈpadu/'),
  ('acreditar', 'VERB', '/a.kɾe.diˈtaɾ/', '/ɐkɾɨdiˈtaɾ/'),
  ('presente', 'NOUN', '/pɾeˈzẽ.tɨ/', '/pɾɨˈzẽtɨ/'),
  ('cozinhar', 'VERB', '/ku.ziˈɲɐɾ/', '/kuziˈɲaɾ/'),
  ('cor', 'NOUN', '/koʁ/', '/koɾ/'),
  ('ficar', 'VERB', '/fiˈkaʁ/', '/fiˈkaɾ/'),
  ('olhar', 'VERB', '/oˈʎaɾ/', '/ɔˈʎaɾ/'),
  ('mostrar', 'VERB', '/moʃˈtraɾ/', '/muʃˈtɾaɾ/'),
  ('adorar', 'VERB', '/ɐdoˈɾaɾ/', '/ɐduˈɾaɾ/'),
  ('perguntar', 'VERB', '/peɾɡunˈtaɾ/', '/pɨɾɡũˈtaɾ/'),
  ('preferir', 'VERB', '/pɾefeˈɾiɾ/', '/pɾɨfɨˈɾiɾ/'),
  ('vestido', 'NOUN', '/vesˈtʃidu/', '/vɨʃˈtidu/'),
  ('responder', 'VERB', '/ʁes.põˈdeɾ/', '/ʁɨʃpõˈdeɾ/'),
  ('sair', 'VERB', '/saˈiɾ/', '/sɐˈiɾ/'),
  ('pequeno-almoço', 'NOUN', '/pɨˈkenu alˈmo.su/', '/pɨˌkenualˈmosu/'),
  ('verde', 'ADJECTIVE', '/ˈveʁ.d͡ʒi/', '/ˈveɾdɨ/'),
  ('pessoa', 'NOUN', '/peˈso.a/', '/pɨˈsoɐ/'),
  ('telefone', 'NOUN', '/tɨˈlɛfɔnɨ/', '/tɨlɨˈfɔnɨ/'),
  ('explicar', 'VERB', '/iʃpliˈkaɾ/', '/ɨʃpliˈkaɾ/'),
  ('legume', 'NOUN', '/lɛˈɡumɨ/', '/lɨˈɡumɨ/'),
  ('conversar', 'VERB', '/kõvɛɾˈsaɾ/', '/kõvɨɾˈsaɾ/'),
  ('vazio', 'ADJECTIVE', '/vaˈziu/', '/vɐˈziu/'),
  ('dormitório', 'NOUN', '/duɾmiˈtɔɾiu/', '/duɾmiˈtɔɾju/'),
  ('assistir', 'VERB', '/ɐsiˈʃiɾ/', '/ɐsiʃˈtiɾ/'),
  ('preparar', 'VERB', '/pɾɛpɐˈɾaɾ/', '/pɾɨpɐˈɾaɾ/'),
  ('saudade', 'NOUN', '/sawˈdadɨ/', '/sɐwˈdadɨ/'),
  ('corpo', 'NOUN', '/ˈkɔɾpu/', '/ˈkoɾpu/'),
  ('devagar', 'ADVERB', '/de.vaˈɡaɾ/', '/dɨvɐˈɡaɾ/'),
  ('sobre', 'PREPOSITION', '/ˈso.bɾi/', '/ˈsobɾɨ/'),
  ('parede', 'NOUN', '/pɐˈɾeðɨ/', '/pɐˈɾedɨ/'),
  ('continuar', 'VERB', '/kõtinwˈaɾ/', '/kõtiˈnwaɾ/'),
  ('gastar', 'VERB', '/ɡaʃˈtaɾ/', '/ɡɐʃˈtaɾ/'),
  ('autocarro', 'NOUN', '/ˌaw.toˈka.ʁu/', '/ˌawtɔˈkaʁu/'),
  ('endereço', 'NOUN', '/ẽdɨˈɾɛsu/', '/ẽdɨˈɾesu/'),
  ('lado', 'NOUN', '/ˈlaðu/', '/ˈladu/'),
  ('museu', 'NOUN', '/muˈzeu̯/', '/muˈzew/'),
  ('divertido', 'ADJECTIVE', '/di.veɾˈtidu/', '/divɨɾˈtidu/'),
  ('leite', 'NOUN', '/ˈlej.tɨ/', '/ˈlɐjtɨ/'),
  ('parar', 'VERB', '/paˈɾaɾ/', '/pɐˈɾaɾ/'),
  ('chover', 'VERB', '/ʃoˈveɾ/', '/ʃuˈveɾ/'),
  ('esperança', 'NOUN', '/espeˈɾɐ̃sɐ/', '/ɨʃpɨˈɾɐ̃sɐ/'),
  ('junto', 'ADJECTIVE', '/ʒũtu/', '/ˈʒũtu/'),
  ('caminhar', 'VERB', '/kamiˈɲaɾ/', '/kɐmiˈɲaɾ/'),
  ('restaurante', 'NOUN', '/ʁɨʃtɐuˈɾɐ̃tɨ/', '/ʁɨʃtawˈɾɐ̃tɨ/'),
  ('passado', 'NOUN', '/pɐˈsaðu/', '/pɐˈsadu/'),
  ('desculpar', 'VERB', '/dʒiskuɫˈpaɾ/', '/dɨʃkulˈpaɾ/'),
  ('bem', 'ADVERB', '/bẽj̃/', '/bɐ̃j̃/'),
  ('obrigado', 'INTERJECTION', '/o.bɾiˈɡa.du/', '/ɔbɾiˈɡadu/'),
  ('estudante', 'NOUN', '/iʃtuˈdɐtʃi/', '/ɨʃtuˈdɐ̃tɨ/'),
  ('alegre', 'ADJECTIVE', '/aˈlɛɡɾi/', '/ɐˈlɛɡɾɨ/'),
  ('homem', 'NOUN', '/ˈɔmẽ/', '/ˈɔmɐ̃j̃/'),
  ('irmão', 'NOUN', '/iʁˈmɐ̃w/', '/iɾˈmɐ̃w̃/'),
  ('portugal', 'NOUN', '/puɾtuˈɣal/', '/puɾtuˈɡal/'),
  ('trazer', 'VERB', '/tɾaˈzeɾ/', '/tɾɐˈzeɾ/')
) AS v(lemma, pos, "oldIpa", "newIpa")
WHERE c."languageCode" = 'pt'
  AND c.lemma = v.lemma
  AND c."partOfSpeech" = v.pos::"PartOfSpeech"
  AND c.ipa = v."oldIpa";

UPDATE "VocabularyCard"
SET ipa = replace(replace(replace(replace(ipa, '''', 'ˈ'), '.', ''), 'ɫ', 'l'), '͡', '')
WHERE "languageCode" = 'pt'
  AND ipa ~ '[''.ɫ͡]';

UPDATE "CardTranslation" t
SET translation = v."newText"
FROM "VocabularyCard" c,
  (VALUES
  ('ser', 'VERB', '是 (to be, permanent characteristics)', '是（表示本質、身分）'),
  ('estar', 'VERB', '是 (用於表示狀態或位置)', '是（用於表示狀態或位置）'),
  ('fazer', 'VERB', '做, 製作', '做，製作'),
  ('com', 'PREPOSITION', '和...一起, 帶有', '和...一起，帶有'),
  ('gente', 'NOUN', '人們, 我們 (非正式)', '人們，我們（非正式）'),
  ('voltar', 'VERB', '返回, 回來', '返回，回來'),
  ('acabar', 'VERB', '結束, 完成', '結束，完成'),
  ('manhã', 'NOUN', '早上, 上午', '早上，上午'),
  ('só', 'ADVERB', '只有, 僅僅', '只有，僅僅'),
  ('pedir', 'VERB', '請求, 點餐', '請求，點餐'),
  ('custar', 'VERB', '花費, 值', '花費，值'),
  ('caminho', 'NOUN', '路, 道路', '路，道路'),
  ('entrar', 'VERB', '進入, 進來', '進入，進來'),
  ('sair', 'VERB', '離開, 出去', '離開，出去'),
  ('autocarro', 'NOUN', '公共汽車', '公車'),
  ('lavar', 'VERB', '洗 (xǐ)', '洗'),
  ('cão', 'NOUN', '狗 (gǒu)', '狗'),
  ('sem', 'PREPOSITION', '沒有 (méiyǒu), 無 (wú)', '沒有，無'),
  ('pouco', 'ADJECTIVE', '少量的, 不多', '少量的，不多')
  ) AS v(lemma, pos, "oldText", "newText")
WHERE t."cardId" = c.id
  AND t."nativeLanguageCode" = 'zh'
  AND c."languageCode" = 'pt'
  AND c.lemma = v.lemma
  AND c."partOfSpeech" = v.pos::"PartOfSpeech"
  AND t.translation = v."oldText";

UPDATE "ExampleSentence" e
SET text = v."newText", "audioUrl" = NULL
FROM "VocabularyCard" c,
  (VALUES
  ('esperar', 'VERB', 'Eu espero o ônibus aqui.', 'Eu espero o autocarro aqui.'),
  ('tomar', 'VERB', 'Ela toma o ônibus.', 'Ela toma o autocarro.'),
  ('ficar', 'VERB', 'Onde fica o banheiro?', 'Onde fica a casa de banho?')
  ) AS v(lemma, pos, "oldText", "newText")
WHERE e."cardId" = c.id
  AND c."languageCode" = 'pt'
  AND c.lemma = v.lemma
  AND c."partOfSpeech" = v.pos::"PartOfSpeech"
  AND e.text = v."oldText";

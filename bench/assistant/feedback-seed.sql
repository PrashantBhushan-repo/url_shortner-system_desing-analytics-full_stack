-- B10 end-to-end check (bench database pburls_bench ONLY): synthetic signed-in chats with thumbs-down votes.
-- One expired thread must be ignored (retention); one question carries an e-mail and must be skipped.
DO $$
DECLARE u text; t1 uuid := gen_random_uuid(); t2 uuid := gen_random_uuid(); t3 uuid := gen_random_uuid(); a bigint;
BEGIN
  IF current_database() <> 'pburls_bench' THEN RAISE EXCEPTION 'bench database only'; END IF;
  SELECT id INTO u FROM "User" ORDER BY id LIMIT 1;
  INSERT INTO "AssistantThread"(id,user_id,title,message_count,expires_at) VALUES
    (t1,u,'b10 check',6,now()+interval '30 days'), (t2,u,'b10 check 2',2,now()+interval '30 days'), (t3,u,'b10 expired',2,now()-interval '1 day');
  -- 1. same question twice (different wording) -> one candidate with 2 down votes
  INSERT INTO "AssistantMessage"(thread_id,role,content) VALUES (t1,'user','Can I schedule a link to change destination later?');
  INSERT INTO "AssistantMessage"(thread_id,role,content,meta) VALUES (t1,'assistant','The available documentation does not establish an answer.','{"code":"INSUFFICIENT_EVIDENCE","outcome":"INSUFFICIENT_EVIDENCE"}') RETURNING id INTO a;
  INSERT INTO "AssistantFeedback"(user_id,message_id,rating,reason) VALUES (u,a,'down','missing_feature');
  INSERT INTO "AssistantMessage"(thread_id,role,content) VALUES (t2,'user','can i schedule a link to change destination later');
  INSERT INTO "AssistantMessage"(thread_id,role,content,meta) VALUES (t2,'assistant','The available documentation does not establish an answer.','{"code":"INSUFFICIENT_EVIDENCE"}') RETURNING id INTO a;
  -- second vote must come from a different message (one vote per user per answer)
  INSERT INTO "AssistantFeedback"(user_id,message_id,rating,reason) VALUES (u,a,'down','incomplete');
  -- 2. a grounded answer rated incorrect
  INSERT INTO "AssistantMessage"(thread_id,role,content) VALUES (t1,'user','Do repeated clicks from one person count twice?');
  INSERT INTO "AssistantMessage"(thread_id,role,content,meta) VALUES (t1,'assistant','Yes, every click counts [1].','{"code":"GROUNDED_ANSWER","sources":[{"ref":1,"title":"Unique visitors","href":"/help"}]}') RETURNING id INTO a;
  INSERT INTO "AssistantFeedback"(user_id,message_id,rating,reason) VALUES (u,a,'down','incorrect');
  -- 3. question with an e-mail: must be skipped
  INSERT INTO "AssistantMessage"(thread_id,role,content) VALUES (t1,'user','Why can jane.doe@example.com not sign in?');
  INSERT INTO "AssistantMessage"(thread_id,role,content,meta) VALUES (t1,'assistant','Remove personal data.','{"code":"REMOVE_PRIVATE_INPUT"}') RETURNING id INTO a;
  INSERT INTO "AssistantFeedback"(user_id,message_id,rating) VALUES (u,a,'down');
  -- 4. expired thread: must be ignored
  INSERT INTO "AssistantMessage"(thread_id,role,content) VALUES (t3,'user','This expired question must never be exported');
  INSERT INTO "AssistantMessage"(thread_id,role,content,meta) VALUES (t3,'assistant','x','{}') RETURNING id INTO a;
  INSERT INTO "AssistantFeedback"(user_id,message_id,rating) VALUES (u,a,'down');
END $$;
